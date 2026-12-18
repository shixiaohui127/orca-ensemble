// The quality model of a run (S1, pure): which gates a delivery answers to, the results collected for them, the
// verdict on a task's done declaration, and the fail-closed audit of the whole delivery. No IO and no runtime imports
// — the plugin (S2+) feeds it gate results and evidence, the lead (S3) sets waivers and the repair budget, and the
// dashboard (S4) reads the audit. Every function here is deterministic so the tests and the daemon share one semantics.
import type { BoardTask, Brief, Run } from "./collab";
import type { FlowAction, FlowParty, NewEvent, RunComponent } from "./flow";

/** Bumped whenever the quality model changes shape; runs on disk may still carry an older one. */
export const QUALITY_VERSION = 1;

/** What a gate checks: a command the plugin runs, a reviewer's verdict, or one line of the brief's acceptance list. */
export const GATE_KINDS = ["command", "review", "acceptance"] as const;
export type GateKind = (typeof GATE_KINDS)[number];

/** Where a gate was agreed: the team's defaults, the brief's acceptance list, or the lead for this run. */
export type GateSource = "team" | "brief" | "lead";

/** Which tasks a gate covers; empty lists mean every role and every file. */
export interface GateApplies {
  roles?: string[];
  files?: string[];
}

export interface GateSpec {
  /** `build`, `typecheck`, `acceptance:1`, … unique within the run. */
  id: string;
  kind: GateKind;
  /** The command to run from the workspace root; required for kind "command". */
  command?: string;
  args?: string[];
  cwd?: string;
  /** Missing means DEFAULT_TIMEOUT_MS; anything past MAX_TIMEOUT_MS is clamped at resolveGates. */
  timeoutMs?: number;
  /** Failing this gate blocks the task's verification; false = the result is a warning the audit reports. */
  required: boolean;
  applies?: GateApplies;
  title?: string;
  description?: string;
  source: GateSource;
}

export type GateState = "queued" | "running" | "passed" | "failed" | "invalid" | "waived" | "stale" | "infra-error";

export type FindingSeverity = "blocker" | "high" | "medium" | "low" | "info";

export interface Finding {
  id: string;
  severity: FindingSeverity;
  message: string;
  /** A later result or repair addressed it; unresolved blocker/high findings keep the audit from passing. */
  resolved?: boolean;
}

/** One execution (or waiver) of a gate for one revision of one task. */
export interface GateRun {
  /** `G1`, `G2`, … in arrival order (by seq). */
  id: string;
  seq: number;
  gateId: string;
  /** The task whose revision was checked; null for run-level gates. */
  taskId: string | null;
  /** The task revision the result answers for; results for older revisions are stale. */
  taskRevision: number;
  /** Digest of the task state the result covers, when the plugin fences by content as well. */
  digest?: string;
  state: GateState;
  startedAt: string;
  finishedAt?: string;
  /** Who produced the result: "plugin" for commands, the reviewer's agent id for reviews, "user" for waivers. */
  by?: string;
  exitCode?: number;
  durationMs?: number;
  summary?: string;
  /** Evidence ids the result rests on (changed paths, log tail). */
  evidence: string[];
  findings: Finding[];
  /** Who ran a review gate, for reviewer independence. */
  agentId?: string;
  independence?: ReviewerIndependence;
}

export type EvidenceKind = "changed-paths" | "log-tail" | "exit-code" | "notes";

/** Proof collected while a gate ran: the changed paths, a log tail, an exit code, or free notes. */
export interface Evidence {
  id: string;
  kind: EvidenceKind;
  by: string;
  at: string;
  /** JSON for "changed-paths" (a string[]), plain text otherwise; tails are clipped to EVIDENCE_TAIL_BYTES. */
  content: string;
}

/** One repair round the lead approved on a task after its gates failed. */
export interface RepairRecord {
  seq: number;
  taskId: string;
  /** The task revision the repair works on; every done→repair round bumps the task's revision once. */
  revision: number;
  by: string;
  at: string;
  cause: { gateRunId?: string; findingIds: string[] };
}

/** The plugin's verdict on a task's latest done declaration; lives on the task, not the run. */
export interface TaskVerification {
  state: "pending" | "passed" | "failed" | "needs-human" | "waived";
  /** The revision these gate results answer for; each done→repair loop increments it once. */
  revision: number;
  /** Ids of the gate results this verdict was computed from, oldest first. */
  gateRuns: string[];
  /** Digest of the task state the verdict covers. */
  digest?: string;
  at: string;
}

export type QualityStatus = "active" | "off" | "needs-human";

export interface RepairBudget {
  /** Repairs allowed per task after a failed gate; the team's config may set another max (default MAX_REPAIRS). */
  max: number;
  used: number;
}

/** The run's quality state: the gates agreed at creation and everything collected since. */
export interface RunQuality {
  version: number;
  status: QualityStatus;
  gates: GateSpec[];
  /** Newest last; past MAX_GATE_RUNS the oldest results drop off. */
  runs: GateRun[];
  evidence: Evidence[];
  repairs: RepairRecord[];
  /** Paths the brief or the team took out of scope, snapshotted so audits don't depend on live config. */
  outOfScope: string[];
  /** Forbidden-zone paths the lead explicitly let artifacts into; protected zones can't be released. */
  allowedArtifacts: string[];
  budget: RepairBudget;
  audit?: DeliveryAudit;
}

export type PathClass = "in-scope" | "out-of-scope" | "forbidden" | "illegal";

export interface QualityScope {
  inScope: string[];
  outOfScope: string[];
  forbidden: string[];
}

export interface DeliveryAudit {
  at: string;
  verdict: "pass" | "fail" | "needs-human";
  tasks: { id: string; state: string; verification: string; covered: boolean }[];
  coverage: { criterion: string; gateId: string; state: GateState | "missing" }[];
  changedPaths: { path: string; classification: PathClass }[];
  forbidden: string[];
  findings: { id: string; gateId: string; severity: FindingSeverity; resolved: boolean }[];
  gaps: string[];
}

/** Structural shape of the team's gate config; the zod wiring around it lands with the plugin (S2). */
export interface TeamQualityConfig {
  gates?: GateSpec[];
  outOfScope?: string[];
  allowedArtifacts?: string[];
}

export type ReviewerIndependence = "ok" | "best-effort" | "unavailable";

/** A gate result the plugin (or a waived review) reports back. */
export interface GateResultInput {
  /** Complete this queued/running record instead of matching by (gate, task, revision). */
  id?: string;
  gateId: string;
  taskId: string | null;
  taskRevision: number;
  digest?: string;
  state: Exclude<GateState, "queued" | "running">;
  by?: string;
  exitCode?: number;
  durationMs?: number;
  summary?: string;
  evidence?: string[];
  findings?: Finding[];
  agentId?: string;
  independence?: ReviewerIndependence;
  /** The plugin's arrival order; a repeat of an already-recorded seq is a no-op. */
  seq?: number;
}

export type GateRejection = "stale" | "unknown" | "not-running";

/** Repairs allowed per task after a failed gate. */
export const MAX_REPAIRS = 3;
export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 600_000;
/** Gate results and evidence a run keeps; older entries drop off. */
export const MAX_GATE_RUNS = 300;
export const MAX_EVIDENCE = 500;
export const EVIDENCE_TAIL_BYTES = 65_536;
/** Zones nothing may write into and no config may release: VCS and harness state, env files, secrets. */
export const PROTECTED_FORBIDDEN = [".git/", ".orca/", ".agents/runs/", ".env*", "secrets/", "*.key", "*.pem"] as const;
/** Zones gated off by default; the lead's allowedArtifacts may release them (plan: node_modules, dist, build, out, coverage). */
export const DEFAULT_FORBIDDEN = ["node_modules/", "dist/", "build/", "out/", "coverage/"] as const;

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`);

const normalizePath = (path: string) => path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\.\//, "").replace(/\/$/, "");

/** A pattern with `*` compiles to a matcher (stars never cross a `/`), anything else matches as a path prefix. */
const compilePattern = (pattern: string): RegExp | string => {
  const value = normalizePath(pattern);
  if (!value.includes("*")) return value;
  const source = value.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*");
  return new RegExp(`^${source}$`);
};

const matchPath = (pattern: string, path: string): boolean => {
  const compiled = compilePattern(pattern);
  const value = normalizePath(path);
  if (compiled instanceof RegExp) return compiled.test(value);
  return value === compiled || value.startsWith(`${compiled}/`);
};

/** True when the two path sets touch at all (gate → task applicability, reviewer independence). */
const pathsOverlap = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === 0 || b.length === 0 ? true : a.some((x) => b.some((y) => matchPath(x, y) || matchPath(y, x)));

/** True when every required path is covered: changed `src/` covers a required `src/a.ts`. */
export function covers(changedPaths: readonly string[], required: readonly string[]): boolean {
  return required.every((file) => changedPaths.some((path) => matchPath(path, file) || matchPath(file, path)));
}

const isIllegal = (path: string): boolean => {
  const value = normalizePath(path);
  return value.startsWith("/") || value.startsWith("//") || /^[A-Za-z]:/.test(value) || value.split("/").includes("..");
};

/**
 * Where a changed path stands against a task's scope. Priority (fail-closed): illegal > forbidden > out-of-scope >
 * in-scope. A task with no declared files covers the whole workspace; a forbidden pattern is a zone, so an artifact
 * ("dist/report.js") matches its zone pattern ("dist/") too.
 */
export function classifyPath(path: string, scope: QualityScope): PathClass {
  if (isIllegal(path)) return "illegal";
  if (scope.forbidden.some((pattern) => matchPath(pattern, path) || matchPath(path, pattern))) return "forbidden";
  if (scope.outOfScope.some((pattern) => matchPath(pattern, path))) return "out-of-scope";
  if (scope.inScope.length === 0 || scope.inScope.some((pattern) => matchPath(pattern, path))) return "in-scope";
  return "out-of-scope";
}

/** The run's forbidden zones: the defaults plus the protected set, minus what allowedArtifacts may release. */
export function forbiddenOf(run: Run): string[] {
  const allowed = run.quality?.allowedArtifacts ?? [];
  const releasable = (pattern: string) =>
    !PROTECTED_FORBIDDEN.some((kept) => matchPath(kept, pattern) || matchPath(pattern, kept)) &&
    allowed.some((artifact) => matchPath(artifact, pattern) || matchPath(pattern, artifact));
  return [...DEFAULT_FORBIDDEN, ...PROTECTED_FORBIDDEN].filter((pattern) => !releasable(pattern));
}

/**
 * A task's scope, derived fresh on every call: nothing is copied into the run, so a repair that grows the brief's
 * out-of-scope list (or an allowed artifact the lead released) is picked up on the next audit.
 */
export function scopeOf(run: Run, task: BoardTask): QualityScope {
  return {
    inScope: [...new Set(task.files)],
    outOfScope: [...new Set([...(run.brief?.outOfScope ?? []), ...(run.quality?.outOfScope ?? [])])],
    forbidden: forbiddenOf(run),
  };
}

/**
 * The gates a run answers to: the team's config, one per line of the brief's acceptance list (`acceptance:1`, …), and
 * whatever the lead adds. Gates with no command (for kind "command") or an empty id are dropped; ids are unique, first
 * one wins; timeouts are clamped into [1, MAX_TIMEOUT_MS]. The lead's `proposed` gates are assumed confirmed.
 */
export function resolveGates(team: TeamQualityConfig, brief: Brief | null, proposed: readonly GateSpec[] = []): GateSpec[] {
  const gates: GateSpec[] = [];
  const seen = new Set<string>();
  const add = (spec: GateSpec, source: GateSource) => {
    const id = typeof spec?.id === "string" ? spec.id.trim() : "";
    if (!id || seen.has(id) || !(GATE_KINDS as readonly string[]).includes(spec?.kind)) return;
    if (spec.kind === "command" && !(typeof spec.command === "string" && spec.command.trim())) return;
    const gate: GateSpec = { ...spec, id, kind: spec.kind, required: spec.required !== false, source };
    if (typeof gate.timeoutMs === "number" && Number.isFinite(gate.timeoutMs)) gate.timeoutMs = Math.min(Math.max(Math.round(gate.timeoutMs), 1), MAX_TIMEOUT_MS);
    else delete gate.timeoutMs;
    gates.push(gate);
    seen.add(id);
  };
  for (const gate of team.gates ?? []) add(gate, "team");
  brief?.acceptance.forEach((criterion, index) =>
    add({ id: `acceptance:${index + 1}`, kind: "acceptance", required: true, title: clip(criterion.trim(), 120), description: criterion, source: "brief" }, "brief"),
  );
  for (const gate of proposed) add(gate, "lead");
  return gates;
}

/** Gates are on for this run: a quality model exists and the user hasn't switched it off. */
export function gatesOn(run: Run): boolean {
  return run.quality !== undefined && run.quality.status !== "off";
}

/** Whether the gate covers the task at all; acceptance gates are run-level and never gate a single task. */
export function gateApplies(gate: GateSpec, task: BoardTask): boolean {
  if (gate.kind === "acceptance") return false;
  const applies = gate.applies;
  if (applies?.roles?.length && (task.role === null || !applies.roles.includes(task.role))) return false;
  if (applies?.files?.length && !pathsOverlap(applies.files, task.files)) return false;
  return true;
}

/** Tasks declared done whose gates haven't verified them yet; empty when the run has no quality model. */
export function pendingGates(run: Run): string[] {
  if (!gatesOn(run)) return [];
  return run.tasks
    .filter((task) => task.state === "done" && (task.verification === undefined || task.verification.state === "pending"))
    .map((task) => task.id);
}

const isTerminal = (record: GateRun): boolean => record.state !== "queued" && record.state !== "running";

const byArrival = (a: GateRun, b: GateRun): number => (a.finishedAt ?? a.startedAt).localeCompare(b.finishedAt ?? b.startedAt) || a.seq - b.seq;

const latestRun = (runs: readonly GateRun[], gateId: string): GateRun | undefined =>
  runs.filter((entry) => entry.gateId === gateId).sort(byArrival).at(-1);

/** Gate results left over from an earlier revision of the task; the plugin re-runs those gates instead of trusting them. */
export function staleRuns(run: Run, taskId: string): GateRun[] {
  if (!gatesOn(run)) return [];
  const task = run.tasks.find((entry) => entry.id === taskId);
  const verification = task?.verification;
  if (!task || !verification) return [];
  return (run.quality?.runs ?? []).filter(
    (entry) =>
      entry.taskId === taskId &&
      (entry.taskRevision < verification.revision ||
        (entry.digest !== undefined && verification.digest !== undefined && entry.digest !== verification.digest)),
  );
}

/** Verifies a task from its gate records: newest record per applicable gate wins. */
function recomputeVerification(task: BoardTask, quality: RunQuality, now: string): TaskVerification {
  const revision = task.verification?.revision ?? 0;
  const records = quality.runs.filter((entry) => isTerminal(entry) && entry.taskId === task.id && entry.taskRevision === revision);
  const applicable = quality.gates.filter((gate) => gateApplies(gate, task));
  const required = applicable.filter((gate) => gate.required).map((gate) => ({ gate, record: latestRun(records, gate.id) }));
  const infra = applicable.some((gate) => latestRun(records, gate.id)?.state === "infra-error");
  const failed = required.some(({ record }) => record !== undefined && (record.state === "failed" || record.state === "invalid"));
  const passed = required.length > 0 && required.every(({ record }) => record !== undefined && (record.state === "passed" || record.state === "waived"));
  return {
    state: infra ? "needs-human" : failed ? "failed" : passed ? "passed" : "pending",
    revision,
    gateRuns: [...records].sort(byArrival).map((entry) => entry.id),
    digest: task.verification?.digest,
    at: now,
  };
}

/**
 * Records a gate result (S1 pure core of the plugin's `gates.apply`): fences by task revision and digest, dedupes by
 * seq, completes the queued/running record the result belongs to (or appends one), recomputes the task's verification,
 * and flips the run to "needs-human" on infra errors. Rejections: "unknown" (no quality model or no such gate),
 * "stale" (an older revision or a digest mismatch), "not-running" (nothing open matches). Never throws.
 */
export function applyGateResult(run: Run, input: GateResultInput, now: string): { run: Run; rejected?: GateRejection } {
  const quality = run.quality;
  const gate = quality?.gates.find((entry) => entry.id === input.gateId);
  if (!quality || !gate) return { run, rejected: "unknown" };
  const task = input.taskId === null ? undefined : run.tasks.find((entry) => entry.id === input.taskId);
  if (task && input.taskRevision < (task.verification?.revision ?? 0)) return { run, rejected: "stale" };
  if (task && input.digest !== undefined && task.verification?.digest !== undefined && input.digest !== task.verification.digest) return { run, rejected: "stale" };

  const finish = (record: GateRun): GateRun => ({
    ...record,
    state: input.state,
    finishedAt: now,
    exitCode: input.exitCode ?? record.exitCode,
    durationMs: input.durationMs ?? record.durationMs,
    summary: input.summary ?? record.summary,
    evidence: input.evidence ?? record.evidence,
    findings: input.findings ?? record.findings,
    digest: input.digest ?? record.digest,
    by: input.by ?? record.by ?? "plugin",
    agentId: input.agentId ?? record.agentId,
    independence: input.independence ?? record.independence,
  });

  let runs = quality.runs;
  if (input.id !== undefined) {
    const index = runs.findIndex((entry) => entry.id === input.id);
    if (index < 0) return { run, rejected: "not-running" };
    const record = runs[index]!;
    if (isTerminal(record)) return { run }; // an already-recorded result repeats for free
    if (record.gateId !== input.gateId || record.taskId !== input.taskId || record.taskRevision !== input.taskRevision) return { run, rejected: "not-running" };
    runs = runs.map((entry, at) => (at === index ? finish(record) : entry));
  } else {
    const open = runs.findIndex((entry) => !isTerminal(entry) && entry.gateId === input.gateId && entry.taskId === input.taskId && entry.taskRevision === input.taskRevision);
    if (open >= 0) {
      runs = runs.map((entry, at) => (at === open ? finish(runs[open]!) : entry));
    } else {
      const seq = input.seq ?? Math.max(0, ...runs.map((entry) => entry.seq)) + 1;
      if (runs.some((entry) => isTerminal(entry) && entry.gateId === input.gateId && entry.taskId === input.taskId && entry.taskRevision === input.taskRevision && entry.seq === seq)) return { run };
      const record: GateRun = {
        id: `G${seq}`,
        seq,
        gateId: input.gateId,
        taskId: input.taskId,
        taskRevision: input.taskRevision,
        digest: input.digest,
        state: input.state,
        startedAt: now,
        finishedAt: now,
        by: input.by ?? "plugin",
        exitCode: input.exitCode,
        durationMs: input.durationMs,
        summary: input.summary,
        evidence: input.evidence ?? [],
        findings: input.findings ?? [],
        agentId: input.agentId,
        independence: input.independence,
      };
      runs = [...runs, record].slice(-MAX_GATE_RUNS);
    }
  }

  let next: Run = { ...run, quality: { ...quality, runs } };
  if (task) {
    const verification = recomputeVerification(task, next.quality!, now);
    next = { ...next, tasks: next.tasks.map((entry) => (entry.id === task.id ? { ...entry, verification } : entry)) };
    if (verification.state === "needs-human") next = { ...next, quality: { ...next.quality!, status: "needs-human" } };
  }
  return { run: { ...next, updatedAt: now } };
}

/**
 * Asks for one repair round on a task whose gates failed. Infra errors go straight to "needs-human" and cost no
 * budget; past the budget the run needs a human too. Returns "repair" only when the run actually has budget left.
 */
export function requestRepair(run: Run, taskId: string, cause: { gateRunId?: string; findingIds?: string[] }, now: string): { run: Run; action: "repair" | "needs-human" } {
  const quality = run.quality;
  if (!quality || !gatesOn(run)) return { run, action: "needs-human" };
  if (cause.gateRunId) {
    const record = quality.runs.find((entry) => entry.id === cause.gateRunId);
    if (record?.state === "infra-error") return { run: { ...run, updatedAt: now, quality: { ...quality, status: "needs-human" } }, action: "needs-human" };
  }
  const max = quality.budget?.max ?? MAX_REPAIRS;
  const used = quality.budget?.used ?? 0;
  if (used >= max) return { run: { ...run, updatedAt: now, quality: { ...quality, status: "needs-human" } }, action: "needs-human" };
  const task = run.tasks.find((entry) => entry.id === taskId);
  const repair: RepairRecord = { seq: (quality.repairs.at(-1)?.seq ?? 0) + 1, taskId, revision: task?.verification?.revision ?? 0, by: "plugin", at: now, cause: { gateRunId: cause.gateRunId, findingIds: cause.findingIds ?? [] } };
  return {
    run: { ...run, updatedAt: now, quality: { ...quality, repairs: [...quality.repairs, repair], budget: { max, used: used + 1 } } },
    action: "repair",
  };
}

/**
 * Picks who may review a task: anyone who wrote on overlapping files is out (hard), a previous reviewer of the same
 * task is out too but may be fallen back to on a small team ("best-effort" — the audit reports it), and with nobody
 * left the lead decides ("unavailable").
 */
export function pickReviewer(run: Run, taskId: string, candidates: readonly string[]): { agentId: string | null; independence: ReviewerIndependence } {
  const task = run.tasks.find((entry) => entry.id === taskId);
  if (!task) return { agentId: null, independence: "unavailable" };
  const implementers = new Set<string>(task.owner ? [task.owner] : []);
  for (const other of run.tasks) {
    if (other.owner && other.id !== task.id && pathsOverlap(other.files, task.files)) implementers.add(other.owner);
  }
  const reviewers = new Set<string>();
  for (const record of run.quality?.runs ?? []) {
    if (record.taskId === taskId && record.agentId !== undefined && run.quality?.gates.find((gate) => gate.id === record.gateId)?.kind === "review") reviewers.add(record.agentId);
  }
  const fresh = candidates.find((agentId) => !implementers.has(agentId) && !reviewers.has(agentId));
  if (fresh !== undefined) return { agentId: fresh, independence: "ok" };
  const repeat = candidates.find((agentId) => reviewers.has(agentId) && !implementers.has(agentId));
  if (repeat !== undefined) return { agentId: repeat, independence: "best-effort" };
  return { agentId: null, independence: "unavailable" };
}

/**
 * The fail-closed audit of a run's delivery (§8-9): every task done and gate-verified, every acceptance line covered
 * by a passing gate, no forbidden-zone writes, no unresolved blocker/high findings. "needs-human" beats "fail"; a run
 * without gates on fails the audit (callers only audit gated runs; this keeps a stray call honest).
 */
export function auditDelivery(run: Run, now: string): DeliveryAudit {
  const quality = run.quality;
  const scope: QualityScope = {
    inScope: run.tasks.filter((task) => task.state !== "dropped").flatMap((task) => task.files),
    outOfScope: [...(run.brief?.outOfScope ?? []), ...(quality?.outOfScope ?? [])],
    forbidden: quality ? forbiddenOf(run) : [],
  };
  const violations: string[] = [];
  const warnings: string[] = [];

  const tasks = run.tasks.map((task) => {
    const verification = task.verification?.state ?? "pending";
    return { id: task.id, state: task.state, verification, covered: task.state === "done" && (verification === "passed" || verification === "waived") };
  });
  for (const task of tasks) {
    if (task.state === "todo" || task.state === "doing") violations.push(`${task.id} is ${task.state}`);
    else if (task.state === "done" && !task.covered) violations.push(`${task.id} is done but not gate-verified (${task.verification})`);
    // A task the lead dropped was a deliberate call: no gap, never blocks.
  }

  const coverage: DeliveryAudit["coverage"] = [];
  (run.brief?.acceptance ?? []).forEach((criterion, index) => {
    const gateId = `acceptance:${index + 1}`;
    const state = quality ? latestRun(quality.runs, gateId)?.state ?? "missing" : "missing";
    coverage.push({ criterion: clip(criterion.trim(), 120), gateId, state });
  });
  for (const row of coverage) {
    if (row.state !== "passed" && row.state !== "waived") violations.push(`acceptance "${row.criterion}" has no passing gate (${row.state})`);
  }
  if (!run.brief) violations.push("no brief; acceptance coverage cannot be checked");

  const changedPaths: DeliveryAudit["changedPaths"] = [];
  const forbidden: string[] = [];
  for (const evidence of quality?.evidence ?? []) {
    if (evidence.kind !== "changed-paths") continue;
    let paths: string[] = [];
    try {
      const parsed: unknown = JSON.parse(evidence.content);
      if (Array.isArray(parsed)) paths = parsed.filter((entry): entry is string => typeof entry === "string");
    } catch {
      paths = [];
    }
    for (const path of paths) {
      const classification = classifyPath(path, scope);
      if (!changedPaths.some((row) => row.path === path)) changedPaths.push({ path, classification });
      if (classification === "forbidden" || classification === "illegal") {
        if (!forbidden.includes(path)) forbidden.push(path);
      }
    }
  }
  for (const path of forbidden) violations.push(`${path} is in a forbidden zone`);

  const findings: DeliveryAudit["findings"] = [];
  let blockers = 0;
  for (const record of quality?.runs ?? []) {
    for (const finding of record.findings) {
      findings.push({ id: finding.id, gateId: record.gateId, severity: finding.severity, resolved: finding.resolved === true });
      if (finding.resolved !== true && (finding.severity === "blocker" || finding.severity === "high")) blockers += 1;
    }
  }
  if (blockers) violations.push(`${blockers} unresolved blocker/high finding(s)`);

  for (const gate of quality?.gates ?? []) {
    if (gate.required) continue;
    const state = latestRun(quality?.runs ?? [], gate.id)?.state;
    if (state === "failed" || state === "invalid") warnings.push(`gate "${gate.id}" failed (non-blocking)`);
  }

  const needsHuman =
    quality?.status === "needs-human" ||
    tasks.some((task) => task.verification === "needs-human") ||
    (quality?.runs ?? []).some((record) => record.state === "infra-error");
  const verdict: DeliveryAudit["verdict"] = !quality || !gatesOn(run) ? "fail" : needsHuman ? "needs-human" : violations.length ? "fail" : "pass";
  if (!quality || !gatesOn(run)) violations.unshift("quality gates are off");

  return { at: now, verdict, tasks, coverage, changedPaths, forbidden, findings, gaps: [...violations, ...warnings] };
}

/**
 * The flow events between two states of a run's quality model (compare flow.ts's traceRun): gate results by their id,
 * new evidence, new repairs, status flips, and a fresh audit. Transient states (queued, running) log nothing.
 */
export function traceQuality(before: Run | null, after: Run): NewEvent[] {
  const events: NewEvent[] = [];
  const prior = before?.quality;
  const quality = after.quality;
  if (!quality) return events;
  const add = (component: RunComponent, action: FlowAction, direction: "in" | "out", from: FlowParty, to: string[] = [], subject = "", note = "") =>
    events.push({ component, action, direction, from, to, subject, note });

  for (const record of quality.runs) {
    const old = prior?.runs.find((entry) => entry.id === record.id);
    if (old && old.state === record.state) continue;
    if (record.state === "queued" || record.state === "running") continue;
    const subject = record.taskId ?? record.gateId;
    const note = clip(`${record.gateId}${record.summary ? `: ${record.summary}` : ""}`, 160);
    if (record.state === "passed") add("gates", "verify", "in", record.agentId ?? "plugin", [], subject, note);
    else if (record.state === "failed" || record.state === "invalid" || record.state === "infra-error") add("gates", "fail", "in", record.agentId ?? record.by ?? "plugin", [], subject, note);
    else if (record.state === "waived") add("gates", "waive", "in", "user", [], subject, note);
    else if (record.state === "stale") add("gates", "stale", "in", "plugin", [], subject, note);
  }
  const hadEvidence = new Set(prior?.evidence.map((entry) => entry.id) ?? []);
  for (const evidence of quality.evidence) {
    if (!hadEvidence.has(evidence.id)) add("evidence", "verify", "in", evidence.by || "plugin", [], evidence.id, clip(evidence.kind, 60));
  }
  const hadRepairs = new Set(prior?.repairs.map((entry) => entry.seq) ?? []);
  for (const repair of quality.repairs) {
    if (!hadRepairs.has(repair.seq)) add("gates", "repair", "in", repair.by || "plugin", [], repair.taskId, clip(repair.cause.gateRunId ?? "", 60));
  }
  if (quality.status !== prior?.status) {
    if (quality.status === "needs-human") add("gates", "attention", "in", "plugin", [], "", "needs-human");
    else if (quality.status === "active" && prior?.status === "needs-human") add("gates", "resume", "in", "user", [], "", "");
  }
  if (quality.audit && quality.audit !== prior?.audit) add("audit", "audit", "in", "plugin", [], quality.audit.verdict, "");
  return events;
}

/**
 * Fills a run's quality model read from disk: defaults for everything absent, unknown fields kept (an older plugin
 * reading a newer run loses nothing — normalizeRun spreads first and this only adds). A run without a quality model
 * keeps having none.
 */
export function normalizeQuality(value: unknown): RunQuality | undefined {
  if (value === undefined || value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const quality = value as Partial<RunQuality>;
  return {
    ...quality,
    version: typeof quality.version === "number" ? quality.version : QUALITY_VERSION,
    status: quality.status ?? "active",
    gates: Array.isArray(quality.gates) ? quality.gates : [],
    runs: Array.isArray(quality.runs) ? quality.runs : [],
    evidence: Array.isArray(quality.evidence) ? quality.evidence : [],
    repairs: Array.isArray(quality.repairs) ? quality.repairs : [],
    outOfScope: Array.isArray(quality.outOfScope) ? quality.outOfScope : [],
    allowedArtifacts: Array.isArray(quality.allowedArtifacts) ? quality.allowedArtifacts : [],
    budget: { max: quality.budget?.max ?? MAX_REPAIRS, used: quality.budget?.used ?? 0 },
  };
}
