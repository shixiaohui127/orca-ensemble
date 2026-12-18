// Pure quality model for gated runs (S1) — no I/O, no clocks: every function
// takes `now` or reads only from the run. Spec: plans §3, §5.1, §8; fixes from
// the QA review of PR #2 at 6c6f740 (B1/B2/B3, H1–H5, M1/M2/M4, L1).

import type { BoardTask, Run, TaskState } from "./collab";
import type { NewEvent } from "./flow";

export const QUALITY_VERSION = 1;

export const GATE_KINDS = ["command", "review", "acceptance"] as const;
export type GateKind = (typeof GATE_KINDS)[number];
export type GateSource = "team" | "brief" | "lead";

export interface GateApplies {
  roles?: string[];
  files?: string[];
}

/** §3.2: acceptance gates carry the id of the command gate that produces their evidence. */
export type GateSpec = {
  id: string;
  title: string;
  timeoutMs?: number;
  applies?: GateApplies;
  required: boolean;
  source: GateSource;
} & (
  | { kind: "command"; command: string; commandGateId?: never }
  | { kind: "review"; commandGateId?: never }
  | { kind: "acceptance"; commandGateId: string; command?: never }
);

export type GateState =
  | "queued"
  | "running"
  | "passed"
  | "failed"
  | "invalid"
  | "infra-error"
  | "waived"
  | "stale";

export type FindingSeverity = "blocker" | "high" | "medium" | "low";

export interface Finding {
  id: string;
  severity: FindingSeverity;
  path?: string;
  line?: number;
  problem: string;
  requiredFix?: string;
  resolved: boolean;
}

export type EvidenceKind =
  | "gate-output"
  | "artifact-digest"
  | "changed-paths"
  | "review"
  | "waiver"
  | "attestation";

export interface Evidence {
  id: string;
  kind: EvidenceKind;
  gateRunId?: string;
  taskId?: string;
  taskRevision?: number;
  path?: string;
  sha256?: string;
  size?: number;
  content?: string;
  /** Set when content lives on disk (tail only, see EVIDENCE_TAIL_BYTES). */
  file?: string;
  capturedAt: string;
  capturedBy: string;
}

export type ReviewerIndependence = "ok" | "best-effort" | "unavailable";

export interface GateRun {
  seq: number;
  id: string;
  gateId: string;
  kind: GateKind;
  taskId: string | null;
  taskRevision: number;
  digest: string;
  state: GateState;
  by: string;
  startedAt: string;
  finishedAt?: string;
  exitCode?: number;
  durationMs?: number;
  summary: string;
  evidence: string[];
  findings: Finding[];
  waiver?: { by: "user"; reason: string; at: string };
  independence?: ReviewerIndependence;
}

export interface RepairRecord {
  seq: number;
  taskId: string;
  revision: number;
  by: string;
  at: string;
  cause: { gateRunId?: string; findingIds: string[] };
}

export type TaskVerificationState =
  | "pending"
  | "passed"
  | "failed"
  | "needs-human"
  | "stale"
  | "waived";

export interface TaskVerification {
  state: TaskVerificationState;
  revision: number;
  gateRuns: string[];
  digest?: string;
  at?: string;
}

export type QualityStatus = "off" | "active" | "needs-human" | "passed";

export interface RepairBudget {
  max: number;
  used: number;
}

export interface RunQuality {
  version: number;
  outOfScope: string[];
  allowedArtifacts: string[];
  gates: GateSpec[];
  runs: GateRun[];
  evidence: Evidence[];
  repairs: RepairRecord[];
  budget: RepairBudget;
  status: QualityStatus;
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
  by: "plugin";
  verdict: "pass" | "fail" | "needs-human";
  tasks: { id: string; state: TaskState; verification: TaskVerification["state"]; covered: boolean; gaps: string[] }[];
  coverage: { criterion: string; gateId: string; state: GateState | "missing" }[];
  changedPaths: { path: string; classification: PathClass }[];
  /** Paths that block the audit: forbidden, or out-of-scope without an allowlisting pattern. */
  forbidden: string[];
  /** Unresolved findings across all gate records, by severity. */
  findings: { blocker: number; high: number; medium: number; low: number };
  gaps: string[];
}

export interface TeamQualityConfig {
  enabled?: boolean;
  outOfScope?: string[];
  allowedArtifacts?: string[];
  gates?: GateSpec[];
  /** Repair budget ceiling for this team; MAX_REPAIRS is only the default (M2). */
  maxRepairs?: number;
}

export interface GateResultInput {
  id?: string;
  gateId: string;
  taskId: string | null;
  taskRevision: number;
  digest?: string;
  state: Exclude<GateState, "queued" | "running">;
  /** Executor identity: "plugin", a reviewer agent id, or "user" for waivers. */
  by?: string;
  exitCode?: number;
  durationMs?: number;
  summary?: string;
  evidence?: Evidence[];
  findings?: Finding[];
  independence?: ReviewerIndependence;
  seq?: number;
}

export type GateRejection = "stale" | "unknown" | "not-running";

export const MAX_REPAIRS = 3;
export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 600_000;
export const MAX_GATE_RUNS = 300;
export const MAX_EVIDENCE = 500;
export const EVIDENCE_TAIL_BYTES = 65_536;

const PROTECTED_PATTERNS = [".git/", ".orca/", ".agents/runs/", ".env*", "secrets/", "*.key", "*.pem"];
export const PROTECTED_FORBIDDEN = PROTECTED_PATTERNS;
const RELEASABLE_DEFAULTS = ["node_modules/", "dist/", "build/", "out/", "coverage/"];
export const DEFAULT_FORBIDDEN = [...PROTECTED_PATTERNS, ...RELEASABLE_DEFAULTS];

// ---------------------------------------------------------------------------
// Path matching (M4): every pattern matches at ANY depth — a pattern's segment
// list must equal a window of the path's segments, so ".env*" hits "config/.env"
// and "*.key" hits "config/server.key". A trailing "/" makes the pattern a zone:
// that directory and everything below it, at any depth. "x/**" behaves like "x/".
// ---------------------------------------------------------------------------

const SEG_MATCHERS = new Map<string, RegExp>();
const segmentMatcher = (segment: string): RegExp => {
  let re = SEG_MATCHERS.get(segment);
  if (!re) {
    const source = segment
      .split("*")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("[^/]*");
    re = new RegExp(`^${source}$`);
    SEG_MATCHERS.set(segment, re);
  }
  return re;
};

const segmentsOf = (value: string): string[] =>
  value.replace(/\\/g, "/").replace(/^\.\//, "").split("/").filter((part) => part.length > 0);

const windowsMatch = (pattern: string[], segments: string[]): boolean =>
  segments.some((_, at) => pattern.every((part, index) => segmentMatcher(part).test(segments[at + index] ?? "\u0000")));

export const matchPath = (pattern: string, path: string): boolean => {
  const body = pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\*\*\//, "").replace(/\/+$/, "");
  const parts = body.split("/").filter((part) => part.length > 0);
  const segments = segmentsOf(path);
  if (parts.length === 0) return false;
  return windowsMatch(parts, segments);
};

const matchAny = (patterns: string[], path: string): boolean => patterns.some((pattern) => matchPath(pattern, path));

/** §3.3: true when every required file is matched by some reported changed path (superset). */
export function covers(changedPaths: string[], required: string[]): boolean {
  return required.every((file) => changedPaths.some((path) => matchPath(file, path) || matchPath(path, file)));
}

const pathsOverlap = (a: string[], b: string[]): boolean =>
  a.some((x) => b.some((y) => matchPath(x, y) || matchPath(y, x)));

const isIllegal = (path: string): boolean =>
  path.length === 0 ||
  path.includes("\\0") ||
  path.startsWith("/") ||
  /^[A-Za-z]:/.test(path) ||
  segmentsOf(path).includes("..");

// ---------------------------------------------------------------------------
// Scope
// ---------------------------------------------------------------------------

/** The team's releasable patterns, for audit-time decisions only. */
export function allowedArtifactsOf(run: Run): string[] {
  return run.quality?.allowedArtifacts ?? [];
}

/** Protected zones: never releasable, audit fails on any hit (fail-closed). */
export function protectedOf(run: Run): string[] {
  return PROTECTED_FORBIDDEN;
}

/**
 * Releasable forbidden patterns: the protected set plus the default build
 * zones, minus any pattern the team allowlisted (allowedArtifacts can release
 * dist/build/out/coverage and extra out-of-scope paths, §8-4 — never the
 * protected set). Forbidden wins over out-of-scope.
 */
export function forbiddenOf(run: Run): string[] {
  const quality = run.quality;
  const released = quality?.allowedArtifacts ?? [];
  const releasable = (pattern: string): boolean =>
    !PROTECTED_FORBIDDEN.some((p) => matchPath(pattern, p) || matchPath(p, pattern)) &&
    released.some((p) => matchPath(p, pattern) || matchPath(pattern, p));
  const defaults = [...PROTECTED_FORBIDDEN, ...RELEASABLE_DEFAULTS].filter((pattern) => !releasable(pattern));
  return defaults;
}

export function scopeOf(run: Run, task: BoardTask): QualityScope {
  const quality = run.quality;
  return {
    inScope: task.files,
    outOfScope: [...new Set([...(run.brief?.outOfScope ?? []), ...(quality?.outOfScope ?? [])])],
    forbidden: forbiddenOf(run),
  };
}

export function classifyPath(path: string, scope: QualityScope): PathClass {
  if (isIllegal(path)) return "illegal";
  if (matchAny(scope.forbidden, path)) return "forbidden";
  if (matchAny(scope.outOfScope, path)) return "out-of-scope";
  // A task (or the audit's union of task files) confines what may change:
  // anything outside it is out of scope unless a list or release says otherwise.
  if (scope.inScope.length > 0 && !matchAny(scope.inScope, path)) return "out-of-scope";
  return "in-scope";
}

// ---------------------------------------------------------------------------
// Gate resolution
// ---------------------------------------------------------------------------

const clip = (text: string, max = 120): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * Builds the effective gate set: team gates first, then one acceptance gate
 * per brief acceptance line (bound to the first command gate — dropped when
 * the run has none), then lead-proposed additions. First spec for an id wins.
 */
export function resolveGates(
  team: TeamQualityConfig | undefined,
  brief: { title: string; goal: string; acceptance: string[] } | null,
  proposed: GateSpec[] = [],
): GateSpec[] {
  const gates: GateSpec[] = [];
  const add = (input: GateSpec): void => {
    if (!input?.id || !input.kind) return;
    if (gates.some((gate) => gate.id === input.id)) return;
    if (input.kind === "command" && !input.command) return;
    if (input.kind === "acceptance" && !gates.some((gate) => gate.id === input.commandGateId && gate.kind === "command")) return;
    gates.push({
      ...input,
      title: input.title?.trim() ? clip(input.title) : clip(input.id),
      required: input.required !== false,
      timeoutMs: Math.min(Math.max(input.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1), MAX_TIMEOUT_MS),
    });
  };
  for (const gate of team?.gates ?? []) add(gate);
  const commands = () => gates.filter((gate) => gate.kind === "command");
  const lineGates = (brief?.acceptance ?? []).map((line, index) => ({
    id: `acceptance:${index + 1}`,
    kind: "acceptance" as const,
    title: clip(line),
    commandGateId: "",
    required: true,
    source: "brief" as const,
  }));
  for (const gate of lineGates) {
    const bound = commands()[0];
    if (!bound) break;
    add({ ...gate, commandGateId: bound.id });
  }
  for (const gate of proposed) {
    if (gate.kind === "acceptance") {
      const bound = commands()[0];
      if (!bound) continue;
      add({ ...gate, commandGateId: bound.id, source: gate.source ?? "lead" } as GateSpec);
    } else {
      add(gate);
    }
  }
  return gates;
}

export const maxRepairsOf = (team?: TeamQualityConfig): number => Math.max(0, team?.maxRepairs ?? MAX_REPAIRS);

export const gatesOn = (run: Run): boolean => run.quality !== undefined && run.quality.status !== "off";

export function gateApplies(gate: GateSpec, task: BoardTask): boolean {
  const applies = gate.applies;
  if (!applies) return true;
  const fileHit = !applies.files?.length || pathsOverlap(applies.files, task.files);
  const roleHit = !applies.roles?.length || (task.role !== null && applies.roles.includes(task.role));
  return fileHit && roleHit;
}

// ---------------------------------------------------------------------------
// Records: ordering, fencing, recomputation (B3, B1, H5)
// ---------------------------------------------------------------------------

/**
 * B3: gate seq numbers are the authoritative order inside the fence — wall
 * timestamps are only the tie-breaker, never the primary sort.
 */
export const byArrival = (a: GateRun, b: GateRun): number =>
  a.seq - b.seq || (a.finishedAt ?? a.startedAt).localeCompare(b.finishedAt ?? b.startedAt);

const bySeq = (a: GateRun, b: GateRun): number => a.seq - b.seq;
const isTerminal = (record: GateRun): boolean => !["queued", "running"].includes(record.state);
const latestRun = (records: GateRun[], gateId: string): GateRun | undefined =>
  records.filter((record) => record.gateId === gateId).sort(byArrival).at(-1);

export function activeGateRuns(run: Run): GateRun[] {
  return gatesOn(run) ? run.quality!.runs.filter((record) => !isTerminal(record)) : [];
}

export const maxSeq = (records: GateRun[]): number => records.reduce((seq, record) => Math.max(seq, record.seq), 0);

/** The task's fence (verification.revision + digest), or an empty one. */
const fenceOf = (task: BoardTask): { revision: number; digest?: string; gateRuns: string[] } => ({
  revision: task.verification?.revision ?? 0,
  digest: task.verification?.digest,
  gateRuns: task.verification?.gateRuns ?? [],
});

/** Records that do not belong to the task's current fence, by revision/digest — never by time. */
export function staleRuns(run: Run, taskId: string): GateRun[] {
  const task = run.tasks.find((entry) => entry.id === taskId);
  if (!task || !run.quality) return [];
  const fence = fenceOf(task);
  return run.quality.runs.filter(
    (entry) =>
      entry.taskId === taskId &&
      (entry.taskRevision < fence.revision ||
        (fence.digest !== undefined && fence.digest !== "" && entry.digest !== "" && entry.digest !== fence.digest)),
  );
}

/** Evidence entries attached to a gate record, parsed from their captured JSON. */
function evidenceEntries(run: Run, record: GateRun): { paths: string[] | null } {
  const quality = run.quality!;
  const paths: string[] = [];
  for (const id of record.evidence) {
    const entry = quality.evidence.find((evidence) => evidence.id === id);
    if (!entry || entry.kind !== "changed-paths") continue;
    try {
      const parsed: unknown = JSON.parse(entry.content ?? "");
      if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) return { paths: null };
      paths.push(...(parsed as string[]));
    } catch {
      return { paths: null };
    }
  }
  return { paths };
}

/**
 * H1/S1-e: what a review of this task must have covered — the task files plus
 * every changed-path capture recorded for the task across revisions (union).
 */
function reviewRequirement(run: Run, task: BoardTask): string[] {
  const quality = run.quality;
  if (!quality) return [...task.files];
  const required = new Set(task.files);
  // Only non-review records may grow the requirement: a review's own capture must
  // never count as coverage of itself (that would make the superset check vacuous).
  const fromRuns = new Set(
    quality.runs.filter((entry) => entry.taskId === task.id && entry.kind !== "review").flatMap((entry) => entry.evidence),
  );
  for (const entry of quality.evidence) {
    if (!fromRuns.has(entry.id) || entry.kind !== "changed-paths") continue;
    try {
      const parsed: unknown = JSON.parse(entry.content ?? "");
      if (Array.isArray(parsed)) for (const item of parsed) if (typeof item === "string") required.add(item);
    } catch {
      // malformed captures are flagged by the audit, not silently dropped
    }
  }
  return [...required];
}

function reviewCovers(run: Run, record: GateRun, task: BoardTask): { ok: boolean; gaps: string[] } {
  const requirement = reviewRequirement(run, task);
  const { paths } = evidenceEntries(run, record);
  if (paths === null) return { ok: false, gaps: [`${record.id}: changed-paths evidence is malformed`] };
  if (paths.length === 0) return { ok: false, gaps: [`${record.id}: review captured no changed paths`] };
  const uncovered = requirement.filter((file) => !covers(paths, [file]));
  return {
    ok: uncovered.length === 0,
    gaps: uncovered.map((file) => `${record.id} did not cover ${file}`),
  };
}

/**
 * B1: a task's verification state is always recomputed from the gate records
 * at its fence (revision + digest). `task.verification.state` is display only
 * — nothing may trust it.
 */
export function verificationOf(run: Run, task: BoardTask): TaskVerification["state"] {
  if (!gatesOn(run)) return task.verification?.state ?? "pending";
  const quality = run.quality!;
  const v = task.verification;
  // Referenced records that no longer exist make the verification uncheckable.
  if (v && v.gateRuns.length > 0 && v.gateRuns.some((id) => !quality.runs.some((record) => record.id === id))) return "stale";
  const fence = fenceOf(task);
  const records = quality.runs.filter(
    (entry) =>
      isTerminal(entry) &&
      entry.taskId === task.id &&
      entry.taskRevision === fence.revision &&
      (fence.digest === undefined || fence.digest === "" || entry.digest === "" || entry.digest === fence.digest),
  );
  const applicable = quality.gates.filter((gate) => gate.kind !== "acceptance" && gateApplies(gate, task));
  const required = applicable.filter((gate) => gate.required);
  if (required.length === 0) return v?.state === "waived" ? "waived" : "passed";
  let worst = 0; // 0 passed, 1 pending, 2 failed, 3 needs-human
  for (const gate of required) {
    const record = latestRun(records, gate.id);
    let rank: number;
    if (record === undefined || record.state === "stale") rank = 1;
    else if (record.state === "infra-error") rank = 3;
    else if (record.state === "failed" || record.state === "invalid") rank = 2;
    else if (record.state === "passed" && gate.kind === "review") rank = reviewCovers(run, record, task).ok ? 0 : 2;
    else rank = record.state === "passed" || record.state === "waived" ? 0 : 1;
    worst = Math.max(worst, rank);
  }
  return (["passed", "pending", "failed", "needs-human"] as const)[worst];
}

export function pendingGates(run: Run): BoardTask[] {
  if (!gatesOn(run)) return [];
  return run.tasks.filter((task) => {
    if (task.state !== "done") return false;
    const state = verificationOf(run, task);
    return state !== "passed" && state !== "waived";
  });
}

export const qualityBlocksFinish = (run: Run): boolean =>
  gatesOn(run) && (pendingGates(run).length > 0 || run.quality!.status === "needs-human");

/** Recompute and persist the display verification for one task from its records. */
function recomputeVerification(run: Run, task: BoardTask, now: string): TaskVerification {
  const v = task.verification;
  const fence = fenceOf(task);
  const quality = run.quality!;
  const records = quality.runs.filter(
    (entry) => isTerminal(entry) && entry.taskId === task.id && entry.taskRevision === fence.revision,
  );
  const state = verificationOf(run, task);
  return {
    state,
    revision: fence.revision,
    gateRuns: [...records].sort(byArrival).map((entry) => entry.id),
    digest: v?.digest,
    at: now,
  };
}

// ---------------------------------------------------------------------------
// Gate results (H5: ids unique across gates; idempotent replays stay silent)
// ---------------------------------------------------------------------------

function openRecord(quality: RunQuality, input: GateResultInput): GateRun | undefined {
  if (!input.id) return undefined;
  const record = quality.runs.find((entry) => entry.id === input.id);
  if (!record || isTerminal(record)) return undefined;
  if (record.gateId !== input.gateId || record.taskId !== input.taskId || record.taskRevision !== input.taskRevision) {
    return undefined;
  }
  return record;
}

export function applyGateResult(run: Run, input: GateResultInput, now: string): { run: Run; rejected?: GateRejection } {
  if (!run.quality || !gatesOn(run)) return { run, rejected: "unknown" };
  const quality = run.quality;
  const gate = quality.gates.find((entry) => entry.id === input.gateId);
  if (!gate) return { run, rejected: "unknown" };
  const task = input.taskId === null ? undefined : run.tasks.find((entry) => entry.id === input.taskId);
  if (input.taskId !== null && !task) return { run, rejected: "unknown" };
  const fence = fenceOf(task ?? ({ verification: undefined } as BoardTask));
  if (input.taskRevision < fence.revision) return { run, rejected: "stale" };
  if (
    fence.digest !== undefined &&
    fence.digest !== "" &&
    input.digest !== undefined &&
    input.digest !== "" &&
    input.digest !== fence.digest
  ) {
    return { run, rejected: "stale" };
  }

  const runs = [...quality.runs];
  const existing = openRecord(quality, input);
  if (existing) {
    const at = runs.findIndex((entry) => entry.id === existing.id);
    runs[at] = {
      ...existing,
      state: input.state,
      by: input.by ?? existing.by,
      finishedAt: now,
      exitCode: input.exitCode,
      durationMs: input.durationMs,
      digest: input.digest ?? existing.digest,
      summary: input.summary ?? existing.summary,
      evidence: [...new Set([...existing.evidence, ...(input.evidence ?? []).map((entry) => entry.id)])],
      findings: input.findings ?? existing.findings,
      independence: input.independence ?? existing.independence,
      waiver:
        input.state === "waived"
          ? { by: input.by === "user" ? "user" : existing.waiver?.by ?? "user", reason: input.summary ?? "", at: now }
          : existing.waiver,
    };
  } else if (input.id) {
    // An explicit id names an opened record; with none open the result is rejected.
    return { run, rejected: "not-running" };
  } else {
    // Idempotent replay of an already-recorded result: silent no-op.
    const replay =
      input.seq !== undefined &&
      runs.some(
        (entry) =>
          entry.seq === input.seq &&
          entry.gateId === input.gateId &&
          entry.taskId === input.taskId &&
          entry.taskRevision === input.taskRevision,
      );
    if (replay) return { run };
    let seq = input.seq ?? maxSeq(runs) + 1;
    if (runs.some((entry) => entry.seq === seq)) seq = maxSeq(runs) + 1; // H5: seq never collides
    let id = input.id ?? `G${seq}`;
    let bump = 0;
    while (runs.some((entry) => entry.id === id)) id = `G${seq}x${++bump}`; // H5: ids unique across gates
    const record: GateRun = {
      seq,
      id,
      gateId: gate.id,
      kind: gate.kind,
      taskId: input.taskId,
      taskRevision: input.taskRevision,
      digest: input.digest ?? "",
      state: input.state,
      by: input.by ?? "plugin",
      startedAt: now,
      finishedAt: now,
      exitCode: input.exitCode,
      durationMs: input.durationMs,
      summary: input.summary ?? "",
      evidence: (input.evidence ?? []).map((entry) => entry.id),
      findings: input.findings ?? [],
      independence: input.independence,
      waiver:
        input.state === "waived" && input.by === "user"
          ? { by: "user", reason: input.summary ?? "", at: now }
          : undefined,
    };
    runs.push(record);
    if (runs.length > MAX_GATE_RUNS) runs.splice(0, runs.length - MAX_GATE_RUNS);
  }

  const next: Run = {
    ...run,
    updatedAt: now,
    tasks: task ? run.tasks.map((entry) => (entry.id === task.id ? { ...entry } : entry)) : run.tasks,
    quality: { ...quality, runs },
  };
  if (task) {
    const index = next.tasks.findIndex((entry) => entry.id === task.id);
    next.tasks[index] = { ...next.tasks[index], verification: recomputeVerification(next, next.tasks[index], now) };
  }
  next.quality = { ...next.quality!, status: statusFor(next) };
  return { run: next };
}

// ---------------------------------------------------------------------------
// Status and repair (H3, M2)
// ---------------------------------------------------------------------------

/**
 * Quality status derived from the records: needs-human while any pending task
 * is blocked by an infra-error or a failed review at its fence, or once the
 * repair budget is spent; otherwise active.
 */
function statusFor(run: Run): Exclude<QualityStatus, "off"> {
  const quality = run.quality!;
  const pending = pendingGates(run);
  if (pending.length === 0) return quality.status === "passed" ? "passed" : "active";
  for (const task of pending) {
    const fence = fenceOf(task);
    const records = quality.runs.filter(
      (entry) =>
        isTerminal(entry) &&
        entry.taskId === task.id &&
        entry.taskRevision === fence.revision &&
        (fence.digest === undefined || fence.digest === "" || entry.digest === "" || entry.digest === fence.digest),
    );
    for (const gate of quality.gates.filter((entry) => entry.required && entry.kind !== "acceptance" && gateApplies(entry, task))) {
      const record = latestRun(records, gate.id);
      if (record?.state === "infra-error") return "needs-human";
      if (gate.kind === "review" && record?.state === "failed") return "needs-human";
    }
  }
  if (quality.budget.used >= quality.budget.max) return "needs-human";
  return quality.status === "passed" ? "passed" : "active";
}

const needsHuman = (run: Run, now: string): Run => ({
  ...run,
  updatedAt: now,
  quality: { ...run.quality!, status: "needs-human" },
});

/**
 * R3/§3.5: review rejections and infra errors always need a human and never
 * touch the budget; only a command failure (or findings without a gate run)
 * inside the budget produces a repair. An empty cause is a protocol violation
 * — fail closed instead of guessing.
 */
export function requestRepair(
  run: Run,
  taskId: string,
  cause: { gateRunId?: string; findingIds?: string[] },
  now: string,
): { run: Run; action: "repair" | "needs-human" } {
  if (!run.quality || !gatesOn(run)) return { run: needsHuman(run, now), action: "needs-human" };
  const task = run.tasks.find((entry) => entry.id === taskId);
  if (!task) return { run: needsHuman(run, now), action: "needs-human" };
  const record = cause.gateRunId ? run.quality.runs.find((entry) => entry.id === cause.gateRunId) : undefined;
  const gate = record ? run.quality.gates.find((entry) => entry.id === record.gateId) : undefined;
  const reviewRejection = gate?.kind === "review" && (record?.state === "failed" || record?.state === "invalid");
  const infraError = record?.state === "infra-error";
  const emptyCause = !cause.gateRunId && !(cause.findingIds && cause.findingIds.length > 0);
  if (reviewRejection || infraError || emptyCause) {
    return { run: needsHuman(run, now), action: "needs-human" };
  }
  const budget = run.quality.budget;
  if (budget.used >= budget.max) return { run: needsHuman(run, now), action: "needs-human" };
  const repair: RepairRecord = {
    seq: run.quality.repairs.length + 1,
    taskId,
    revision: task.verification?.revision ?? 0,
    by: task.owner ?? "lead",
    at: now,
    cause: { gateRunId: cause.gateRunId, findingIds: cause.findingIds ?? [] },
  };
  const next: Run = {
    ...run,
    updatedAt: now,
    quality: {
      ...run.quality,
      repairs: [...run.quality.repairs, repair],
      budget: { ...budget, used: budget.used + 1 },
    },
  };
  return { run: next, action: "repair" };
}

// ---------------------------------------------------------------------------
// Reviewer independence (H2/S1-b)
// ---------------------------------------------------------------------------

/**
 * pickReviewer: implementers are never reviewers. Implementers = the task's
 * owner, everyone who shipped a repair to it, and owners of tasks sharing
 * files. Fallback to a prior reviewer of the same task is best-effort and is
 * surfaced as such in the audit — never masked.
 */
export function pickReviewer(
  run: Run,
  taskId: string,
  candidates: string[],
): { agentId: string | null; independence: ReviewerIndependence } {
  const task = run.tasks.find((entry) => entry.id === taskId);
  const implementers = new Set<string>();
  if (task?.owner) implementers.add(task.owner);
  if (task) {
    for (const other of run.tasks) {
      if (other.id !== taskId && other.owner && pathsOverlap(other.files, task.files)) implementers.add(other.owner);
    }
  }
  for (const repair of run.quality?.repairs ?? []) if (repair.taskId === taskId) implementers.add(repair.by);
  const priorReviewers = new Set(
    (run.quality?.runs ?? [])
      .filter((record) => record.kind === "review" && record.taskId === taskId && record.by !== "plugin")
      .map((record) => record.by),
  );
  const fresh = candidates.filter((candidate) => !implementers.has(candidate) && !priorReviewers.has(candidate));
  if (fresh.length > 0) return { agentId: fresh[0]!, independence: "ok" };
  const revisit = candidates.find((candidate) => priorReviewers.has(candidate) && !implementers.has(candidate));
  if (revisit !== undefined) return { agentId: revisit, independence: "best-effort" };
  return { agentId: null, independence: "unavailable" };
}

// ---------------------------------------------------------------------------
// Delivery audit (B1/B2/H1/H2/M5) — fail-closed
// ---------------------------------------------------------------------------

const countFindings = (records: GateRun[]): DeliveryAudit["findings"] => {
  const counts = { blocker: 0, high: 0, medium: 0, low: 0 };
  for (const record of records) {
    for (const finding of record.findings) {
      if (finding.resolved) continue;
      if (finding.severity === "blocker" || finding.severity === "high" || finding.severity === "medium" || finding.severity === "low") {
        counts[finding.severity] += 1;
      }
    }
  }
  return counts;
};

export function auditDelivery(run: Run, now: string): DeliveryAudit {
  const quality = run.quality;
  const enabled = quality !== undefined && gatesOn(run);
  const violations: string[] = [];
  const warnings: string[] = [];
  let needsHuman = false;
  if (quality?.status === "needs-human") needsHuman = true; // S1-a: the audit never passes a needs-human run
  if (!enabled) violations.push("quality gates are off");

  const inScope = run.tasks.filter((task) => task.state !== "dropped").flatMap((task) => task.files);
  const scope: QualityScope = {
    inScope,
    outOfScope: [...(run.brief?.outOfScope ?? []), ...(quality?.outOfScope ?? [])],
    forbidden: enabled ? forbiddenOf(run) : [],
  };

  const tasks = run.tasks.map((task) => {
    const verification = verificationOf(run, task);
    const gaps: string[] = [];
    if (task.state === "todo" || task.state === "doing") gaps.push(`task is ${task.state}`);
    else if (task.state === "done" && enabled && verification !== "passed" && verification !== "waived") {
      gaps.push(`done but not gate-verified (${verification})`);
    }
    if (verification === "needs-human") needsHuman = true;
    return { id: task.id, state: task.state, verification, covered: true, gaps };
  });
  // Surface every per-task gap in the audit's top-level list (M5: gaps must be
  // visible without reading per-task detail).
  for (const task of tasks) for (const gap of task.gaps) violations.push(`${task.id}: ${gap}`);

  // Review coverage (H1): recomputed from the records at each task's fence.
  for (const task of run.tasks) {
    const reviewGates = enabled
      ? quality!.gates.filter((gate) => gate.required && gate.kind === "review" && gateApplies(gate, task))
      : [];
    if (task.state !== "done" || reviewGates.length === 0) continue;
    const fence = fenceOf(task);
    const records = quality!.runs.filter(
      (entry) =>
        isTerminal(entry) &&
        entry.taskId === task.id &&
        entry.taskRevision === fence.revision &&
        (fence.digest === undefined || fence.digest === "" || entry.digest === "" || entry.digest === fence.digest),
    );
    for (const gate of reviewGates) {
      const record = latestRun(records, gate.id);
      if (record === undefined || record.state === "stale") {
        const gap = `${task.id}: review gate ${gate.id} has no valid result`;
        violations.push(gap);
        tasks.find((entry) => entry.id === task.id)?.gaps.push(gap);
        continue;
      }
      if (record.state === "passed") {
        const coverage = reviewCovers(run, record, task);
        const row = tasks.find((entry) => entry.id === task.id);
        if (row) row.covered = coverage.ok;
        for (const gap of coverage.gaps) {
          const text = `${task.id}: ${gap}`;
          violations.push(text);
          row?.gaps.push(text);
        }
      } else if (record.state !== "waived") {
        const gap = `${task.id}: review gate ${gate.id} ended as ${record.state}`;
        violations.push(gap);
        tasks.find((entry) => entry.id === task.id)?.gaps.push(gap);
      }
    }
  }

  // Independence (H2): surfaced, never masked.
  for (const record of quality?.runs ?? []) {
    if (record.kind === "review" && record.state === "passed" && record.independence && record.independence !== "ok") {
      violations.push(`${record.taskId ?? "run"}: ${record.id} reviewed by ${record.by} without independence (${record.independence})`);
      needsHuman = true;
    }
  }

  // Acceptance coverage.
  const coverage: DeliveryAudit["coverage"] = [];
  if (enabled) {
    for (const gate of quality!.gates.filter((entry) => entry.kind === "acceptance")) {
      const records = quality!.runs.filter((entry) => entry.gateId === gate.id && isTerminal(entry));
      const record = records.sort(byArrival).at(-1);
      const state: GateState | "missing" = record?.state ?? "missing";
      coverage.push({ criterion: gate.title, gateId: gate.id, state });
      if (state === "missing") violations.push(`acceptance "${gate.title}" (${gate.id}) has no result`);
      else if (state === "infra-error") {
        needsHuman = true;
        violations.push(`acceptance "${gate.title}" (${gate.id}) hit an infra error`);
      } else if (state === "failed" || state === "invalid") violations.push(`acceptance "${gate.title}" (${gate.id}) ${state}`);
    }
  }

  // Changed paths (B2): malformed captures fail; out-of-scope fails unless the
  // team allowlisted the path; protected zones never release; illegal always fails.
  const changedPaths: DeliveryAudit["changedPaths"] = [];
  const blocked: string[] = [];
  const released = quality?.allowedArtifacts ?? [];
  const isReleased = (path: string): boolean => released.some((pattern) => matchPath(pattern, path) || matchPath(path, pattern));
  for (const entry of quality?.evidence ?? []) {
    if (entry.kind !== "changed-paths") continue;
    let paths: string[] | null = null;
    try {
      const parsed: unknown = JSON.parse(entry.content ?? "");
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) paths = parsed as string[];
    } catch {
      paths = null;
    }
    if (paths === null) {
      violations.push(`changed-paths evidence ${entry.id} is malformed`);
      continue;
    }
    for (const path of paths) {
      const classification = classifyPath(path, scope);
      changedPaths.push({ path, classification });
      if (classification === "illegal") violations.push(`${path} is illegal (escapes the workspace)`);
      else if (classification === "forbidden") violations.push(`${path} is forbidden`);
      else if (classification === "out-of-scope" && !isReleased(path)) violations.push(`${path} is out of scope`);
      if (classification === "forbidden" || (classification === "out-of-scope" && !isReleased(path))) blocked.push(path);
    }
  }

  // Unresolved findings (blocker/high block; medium/low are warnings).
  const findings = countFindings(quality?.runs ?? []);
  if (findings.blocker + findings.high > 0) violations.push(`${findings.blocker + findings.high} unresolved blocker/high finding(s)`);

  // Required gates with no results at all.
  for (const gate of quality?.gates ?? []) {
    if (gate.kind === "acceptance" || !gate.required) continue;
    if (!quality!.runs.some((record) => record.gateId === gate.id)) violations.push(`gate "${gate.id}" has no results`);
  }
  // Non-blocking gate failures are warnings.
  for (const record of quality?.runs ?? []) {
    const gate = quality!.gates.find((entry) => entry.id === record.gateId);
    const task = record.taskId === null ? undefined : run.tasks.find((entry) => entry.id === record.taskId);
    const superseded = task !== undefined && verificationOf(run, task) === "passed";
    if ((record.state === "failed" || record.state === "invalid") && (gate?.required === false || superseded)) {
      warnings.push(`gate ${record.gateId} failed (non-blocking)`);
    }
  }

  const verdict: DeliveryAudit["verdict"] = !enabled ? "fail" : needsHuman ? "needs-human" : violations.length > 0 ? "fail" : "pass";
  return {
    at: now,
    by: "plugin",
    verdict,
    tasks,
    coverage,
    changedPaths,
    forbidden: blocked,
    findings,
    gaps: [...violations, ...warnings],
  };
}

// ---------------------------------------------------------------------------
// Trace (L1: repair events go to the repairer)
// ---------------------------------------------------------------------------

export function traceQuality(before: Run | null, after: Run): NewEvent[] {
  const events: NewEvent[] = [];
  const prev = before?.quality;
  const quality = after.quality;
  if (!quality) return events;
  for (const record of quality.runs) {
    const was = prev?.runs.find((entry) => entry.id === record.id);
    if (was && was.state === record.state) continue;
    if (record.state === "passed") events.push({ component: "gates", action: "verify", direction: "in", from: record.by, to: record.taskId ? [record.taskId] : [], subject: record.taskId ?? record.gateId, note: `${record.gateId}: ${record.summary}` });
    else if (record.state === "failed") events.push({ component: "gates", action: "fail", direction: "in", from: record.by, to: record.taskId ? [record.taskId] : [], subject: record.taskId ?? record.gateId, note: `${record.gateId}: ${record.summary}` });
    else if (record.state === "waived") events.push({ component: "gates", action: "waive", direction: "in", from: "user", to: [], subject: record.gateId, note: record.summary });
    else if (record.state === "stale") events.push({ component: "gates", action: "stale", direction: "in", from: record.by, to: [], subject: record.gateId, note: record.summary });
  }
  for (const repair of quality.repairs) {
    if (prev?.repairs.some((entry) => entry.seq === repair.seq)) continue;
    // L1 (§3.7): the repair request goes to the agent that will repair.
    events.push({ component: "gates", action: "repair", direction: "out", from: "plugin", to: [repair.by], subject: repair.taskId, note: `repair #${repair.seq}` });
  }
  for (const entry of quality.evidence) {
    if (prev?.evidence.some((captured) => captured.id === entry.id)) continue;
    events.push({ component: "evidence", action: "verify", direction: "in", from: entry.capturedBy, to: [], subject: entry.id, note: entry.kind });
  }
  if (quality.audit && !prev?.audit) {
    events.push({
      component: "audit",
      action: quality.audit.verdict === "pass" ? "verify" : quality.audit.verdict === "needs-human" ? "attention" : "fail",
      direction: "in",
      from: "plugin",
      to: [],
      subject: "delivery",
      note: quality.audit.verdict,
    });
  }
  if (quality.status === "needs-human" && prev && prev.status !== "needs-human") {
    events.push({ component: "gates", action: "attention", direction: "out", from: "plugin", to: [], subject: "quality", note: "needs-human" });
  } else if (quality.status === "active" && prev?.status === "needs-human") {
    events.push({ component: "gates", action: "resume", direction: "out", from: "plugin", to: [], subject: "quality", note: "back to active" });
  }
  return events;
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

/** Maps legacy shapes onto the §3.2 contract so old runs stay readable. */
export function normalizeQuality(quality: unknown): RunQuality {
  const q = (typeof quality === "object" && quality !== null ? quality : {}) as Record<string, unknown>;
  const budget = (typeof q.budget === "object" && q.budget !== null ? q.budget : {}) as Record<string, unknown>;
  const gates = (Array.isArray(q.gates) ? q.gates : []).map((entry) => {
    const gate = entry as Record<string, unknown>;
    return { ...gate, title: typeof gate.title === "string" && gate.title.trim() ? gate.title : String(gate.id ?? ""), required: gate.required !== false };
  }) as GateSpec[];
  const kindOf = (gateId: unknown): GateKind =>
    gates.find((gate) => gate.id === gateId)?.kind ?? "command";
  const runs = (Array.isArray(q.runs) ? q.runs : []).map((entry) => {
    const record = entry as Record<string, unknown>;
    const findings = (Array.isArray(record.findings) ? record.findings : []).map((item) => {
      const finding = item as Record<string, unknown>;
      const severity = finding.severity === "blocker" || finding.severity === "high" || finding.severity === "medium" || finding.severity === "low" ? finding.severity : "low";
      return { ...finding, severity, problem: typeof finding.problem === "string" ? finding.problem : String(finding.message ?? ""), resolved: finding.resolved === true };
    }) as Finding[];
    return {
      ...record,
      kind: kindOf(record.gateId),
      digest: typeof record.digest === "string" ? record.digest : "",
      summary: typeof record.summary === "string" ? record.summary : "",
      by: typeof record.by === "string" && record.by ? record.by : typeof record.agentId === "string" && record.agentId ? record.agentId : "plugin",
      startedAt: typeof record.startedAt === "string" ? record.startedAt : "",
      evidence: Array.isArray(record.evidence) ? record.evidence : [],
      findings,
    };
  }) as GateRun[];
  const evidence = (Array.isArray(q.evidence) ? q.evidence : []).map((item) => {
    const entry = item as Record<string, unknown>;
    const kind = entry.kind === "gate-output" || entry.kind === "artifact-digest" || entry.kind === "changed-paths" || entry.kind === "review" || entry.kind === "waiver" || entry.kind === "attestation"
      ? entry.kind
      : entry.kind === "log-tail" || entry.kind === "exit-code"
        ? "gate-output"
        : "attestation";
    return {
      ...entry,
      kind,
      capturedAt: typeof entry.capturedAt === "string" ? entry.capturedAt : typeof entry.at === "string" ? entry.at : "",
      capturedBy: typeof entry.capturedBy === "string" && entry.capturedBy ? entry.capturedBy : typeof entry.by === "string" && entry.by ? entry.by : "plugin",
    };
  }) as Evidence[];
  const repairs = (Array.isArray(q.repairs) ? q.repairs : []).map((item) => {
    const repair = item as Record<string, unknown>;
    const cause = (typeof repair.cause === "object" && repair.cause !== null ? repair.cause : {}) as Record<string, unknown>;
    return { ...repair, cause: { gateRunId: cause.gateRunId as string | undefined, findingIds: Array.isArray(cause.findingIds) ? cause.findingIds : [] } };
  }) as RepairRecord[];
  const base = q as Partial<RunQuality>;
  return {
    ...base,
    version: QUALITY_VERSION,
    outOfScope: Array.isArray(base.outOfScope) ? base.outOfScope : [],
    allowedArtifacts: Array.isArray(base.allowedArtifacts) ? base.allowedArtifacts : [],
    gates,
    runs,
    evidence,
    repairs,
    budget: {
      max: typeof budget.max === "number" ? budget.max : MAX_REPAIRS,
      used: typeof budget.used === "number" ? budget.used : 0,
    },
    status: base.status === "off" || base.status === "needs-human" || base.status === "passed" ? base.status : "active",
  };
}
