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
  | { kind: "review"; command?: never; commandGateId?: never }
  | { kind: "acceptance"; commandGateId: string; command?: never }
);

export const GATE_STATES = ["queued", "running", "passed", "failed", "invalid", "infra-error", "waived", "stale"] as const;
export type GateState = (typeof GATE_STATES)[number];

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
  /** QA round 8 (low): untouched raw findings entries — diagnostics only,
   * never consulted by routing; keeps the sanitized `findings` auditable. */
  findingsRaw?: unknown[];
  waiver?: { by: "user"; reason: string; at: string };
  independence?: ReviewerIndependence;
  // v1.2 (B/D) + QA round 7 (High): derived protocol-malformation marker —
  // never self-reported. malformed-applies is reserved for the S2 ingress;
  // malformed-state covers unknown gate states (QA round 8, medium ②).
  invalidReason?: "malformed-finding" | "malformed-waiver" | "malformed-applies" | "malformed-state";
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

// "awaiting-task-gates" / "awaiting-run-gates" (QA round 3, B2 PM ruling):
// the run is blocked with nothing dispatchable and quality names which gate
// kind it waits on, so the S2 run-level gate executor knows when to act.
export type QualityStatus = "off" | "active" | "needs-human" | "passed" | "awaiting-task-gates" | "awaiting-run-gates";

export interface RepairBudget {
  max: number;
  used: number;
}

export interface RunQuality {
  version: 1;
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
  /** Evidence ids, referencing entries the plugin already captured (§3.2). */
  evidence?: string[];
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

/** §3.3: true when every required file is matched by some reported changed path. Deliberately one-directional (B5): the changed paths must be a superset of the requirement — a changed path covers a required file when it is the same path, or a folder that contains it. A required folder is NOT covered by a single file inside it. */
export function covers(changedPaths: string[], required: string[]): boolean {
  return required.every((file) => changedPaths.some((path) => matchPath(path, file)));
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
 * Builds the effective gate set: team gates first, then lead-proposed
 * additions, then one acceptance gate per brief acceptance line (bound to the
 * first command gate). First spec for an id wins. B4: acceptance gates are
 * never silently dropped or re-bound — an acceptance whose binding does not
 * resolve to a command gate of this run throws.
 */
export function resolveGates(
  team: TeamQualityConfig | undefined,
  brief: { title: string; goal: string; acceptance: string[] } | null,
  proposed: GateSpec[] = [],
): GateSpec[] {
  const gates: GateSpec[] = [];
  // B4: bindings are validated against every command gate the sources declare,
  // so an acceptance may be listed before its anchor — but a binding to
  // anything that is not a command gate of this run fails loudly.
  const knownCommands = new Set(
    [...(team?.gates ?? []), ...proposed]
      .filter((gate) => gate?.kind === "command" && gate.command)
      .map((gate) => gate.id),
  );
  const add = (input: GateSpec): void => {
    if (!input?.id || !input.kind) return;
    if (input.kind === "command" && !input.command) return;
    // QA round 6 (Blocker ③): a malformed applies spec is a declaration
    // error — it used to silently widen the gate to run level; now it throws,
    // like every other conflicting GateSpec field.
    if (appliesMalformed(input.applies)) {
      throw new Error(`resolveGates: gate "${input.id}" has a malformed applies spec`);
    }
    const requestedTimeout = typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) ? input.timeoutMs : DEFAULT_TIMEOUT_MS;
    const clampedTimeout = Math.min(Math.max(requestedTimeout, 1), MAX_TIMEOUT_MS);
    // B3 (QA round 3): an id may only be reused by an identical declaration —
    // first-in-wins would silently drop a required gate, so conflicts throw.
    // B1 (QA round 4): "identical" means the FULL semantic declaration — kind,
    // command/binding, required, applies, timeout, title, source. A partial
    // match would let a redeclaration silently downgrade a required gate.
    const existing = gates.find((gate) => gate.id === input.id);
    if (existing) {
      const same =
        existing.kind === input.kind &&
        (input.kind !== "command" || existing.command === input.command) &&
        (input.kind !== "acceptance" || existing.commandGateId === input.commandGateId) &&
        (input.required !== false) === existing.required &&
        clampedTimeout === existing.timeoutMs &&
        canonicalApplies(input.applies) === canonicalApplies(existing.applies) &&
        (input.title === undefined || (existing.title ?? "").trim() === String(input.title).trim()) &&
        (input.source === undefined || input.source === existing.source);
      if (!same) {
        throw new Error(`resolveGates: gate id "${input.id}" is declared twice with conflicting definitions (${existing.kind} vs ${input.kind})`);
      }
      return;
    }
    if (input.kind === "acceptance" && !knownCommands.has(input.commandGateId ?? "")) {
      throw new Error(`resolveGates: acceptance gate "${input.id}" is bound to "${input.commandGateId ?? ""}", which is not a command gate of this run`);
    }
    gates.push(normalizeGateSpec(input));
  };
  for (const gate of team?.gates ?? []) add(gate);
  // The brief's acceptance lines keep their place between the team's gates and
  // the lead's additions (unchanged from S1), bound to the first command gate.
  const lineGates = (brief?.acceptance ?? []).map((line, index) => ({
    id: `acceptance:${index + 1}`,
    kind: "acceptance" as const,
    title: clip(line),
    commandGateId: "",
    required: true,
    source: "brief" as const,
  }));
  // The anchor may come from any source (team or lead), in declared order.
  const firstCommand = [...(team?.gates ?? []), ...proposed].find((gate) => gate?.kind === "command" && gate.command);
  if (lineGates.length > 0 && !firstCommand) {
    throw new Error(`resolveGates: brief declares ${lineGates.length} acceptance criterion/criteria but the run has no command gate to verify them`);
  }
  for (const gate of lineGates) {
    // B3 (QA round 3): auto ids skip ids the team or the lead already
    // declared, so a brief acceptance can never be swallowed by a collision.
    let slot = Number(gate.id.slice("acceptance:".length)) || 1;
    while (gates.some((entry) => entry.id === `acceptance:${slot}`)) slot += 1;
    add({ ...gate, id: `acceptance:${slot}`, commandGateId: firstCommand!.id });
  }
  for (const gate of proposed) {
    add(gate);
  }
  return gates;
}

export const maxRepairsOf = (team?: TeamQualityConfig): number => Math.max(0, team?.maxRepairs ?? MAX_REPAIRS);

export const gatesOn = (run: Run): boolean => run.quality !== undefined && run.quality.status !== "off";

export function gateApplies(gate: GateSpec, task: BoardTask): boolean {
  const applies = gate.applies;
  // B1: a gate with no applies is a run-level gate — it applies to the
  // delivery as a whole (its records carry taskId null) and never to a task.
  if (!applies) return false;
  const fileHit = !applies.files?.length || pathsOverlap(applies.files, task.files);
  const roleHit = !applies.roles?.length || (task.role !== null && applies.roles.includes(task.role));
  return fileHit && roleHit;
}

// ---------------------------------------------------------------------------
// Records: ordering, fencing, recomputation (B3, B1, H5)
// ---------------------------------------------------------------------------

/** Arrival order: seq is the only ordering key (§8). Records sharing a seq (legacy data only) keep insertion order — no time-based tiebreak (L3). */
export const byArrival = (a: GateRun, b: GateRun): number =>
  a.seq - b.seq;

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

/** B2: does a record belong to the task's fence? A fence that pins a digest rejects records whose digest is empty, omitted, or different — an empty digest is not a wildcard. */
function atFence(entry: { taskRevision: number; digest: string }, fence: { revision: number; digest?: string }): boolean {
  if (entry.taskRevision !== fence.revision) return false;
  if (fence.digest !== undefined && fence.digest !== "") return entry.digest === fence.digest;
  return true;
}

/** Records that do not belong to the task's current fence, by revision/digest — never by time. */
export function staleRuns(run: Run, taskId: string): GateRun[] {
  const task = run.tasks.find((entry) => entry.id === taskId);
  if (!task || !run.quality) return [];
  const fence = fenceOf(task);
  return run.quality.runs.filter((entry) => entry.taskId === taskId && !atFence(entry, fence));
}

/** Evidence entries attached to a gate record, parsed from their captured JSON. */
function evidenceEntries(run: Run, record: GateRun): { paths: string[] | null } {
  const quality = run.quality!;
  const paths: string[] = [];
  if (!Array.isArray(record.evidence)) return { paths: null }; // QA round 7: raw junk must fail closed, not crash
  for (const id of record.evidence) {
    const entry = quality.evidence.find((evidence) => evidence !== null && evidence.id === id);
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
 * H1/S1-e/M2: what a review of this task must have covered — the task files
 * plus every changed-path capture in the run (union across revisions). A
 * capture recorded only by a review of the task itself is excluded: it could
 * otherwise count as coverage of itself, making the superset check vacuous.
 */
function reviewRequirement(run: Run, task: BoardTask): string[] {
  const quality = run.quality;
  if (!quality) return [...task.files];
  const required = new Set(task.files);
  const fromReviews = new Set(
    quality.runs.filter((entry) => entry.kind === "review" && entry.taskId === task.id).flatMap((entry) => entry.evidence),
  );
  const fromOthers = new Set(
    quality.runs.filter((entry) => !(entry.kind === "review" && entry.taskId === task.id)).flatMap((entry) => entry.evidence),
  );
  for (const entry of quality.evidence) {
    if (entry === null || typeof entry !== "object") continue; // QA round 7: junk-safe
    if (entry.kind !== "changed-paths") continue;
    // A review's own capture grows the requirement only if some non-review
    // record (e.g. a command gate) also captured it — otherwise excluded.
    if (fromReviews.has(entry.id) && !fromOthers.has(entry.id)) continue;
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
  // B1: any non-terminal record at this fence means the verdict is being
  // re-formed (e.g. a gate re-run after a pass) — never report passed.
  if (quality.runs.some((entry) => entry.taskId === task.id && !isTerminal(entry) && atFence(entry, fence))) return "pending";
  const records = quality.runs.filter((entry) => isTerminal(entry) && entry.taskId === task.id && atFence(entry, fence));
  const applicable = quality.gates.filter((gate) => gate.kind !== "acceptance" && gateApplies(gate, task));
  const required = applicable.filter((gate) => gate.required);
  if (required.length === 0) return v?.state === "waived" ? "waived" : "passed";
  let worst = 0; // 0 passed, 1 pending, 2 failed, 3 needs-human
  for (const gate of required) {
    const record = latestRun(records, gate.id);
    let rank: number;
    if (record === undefined || record.state === "stale") rank = 1;
    else if (record.state === "infra-error") rank = 3;
    // v1.2 (B) + QA round 7 (High) + QA round 8 (medium ②a): a MALFORMED
    // record waits for a human, and so does ANY invalid on a review gate —
    // reviewer rejections need a human, they are not "fail retryable". A
    // bare invalid (scope breach, no malformed-* marker) on a non-review
    // gate is repairable and routes like a plain failure.
    else if (record.state === "invalid") rank = record.invalidReason || gate.kind === "review" ? 3 : 2;
    else if (record.state === "failed") rank = 2;
    else if (record.state === "passed" && gate.kind === "review") rank = reviewCovers(run, record, task).ok ? 0 : 2;
    // B2: a waived result without a shape-valid waiver object proves nothing.
    else if (record.state === "waived") rank = waiverShaped(record.waiver) ? 0 : 2;
    else rank = record.state === "passed" ? 0 : 1;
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

/**
 * B1: run-level gates (no applies; records carry taskId null), with each
 * gate's latest record. They are judged here — at run level — and never
 * through a task's verification.
 */
export function runLevelGateResults(run: Run): { gate: GateSpec; record: GateRun | undefined }[] {
  if (!gatesOn(run)) return [];
  const nullRecords = run.quality!.runs.filter((entry) => entry.taskId === null);
  return run.quality!.gates
    .filter((gate) => gate.kind !== "acceptance" && gate.applies === undefined)
    .map((gate) => ({ gate, record: latestRun(nullRecords, gate.id) }));
}

/** QA round 5 (B1): a waiver is only a waiver when it is shape-valid per §3.2 — user-attributed, non-empty reason, parseable time. Anything else proves nothing. */
const waiverShaped = (waiver: GateRun["waiver"]): waiver is NonNullable<GateRun["waiver"]> =>
  typeof waiver === "object" &&
  waiver !== null &&
  waiver.by === "user" &&
  typeof waiver.reason === "string" &&
  waiver.reason.trim().length > 0 &&
  typeof waiver.at === "string" &&
  !Number.isNaN(Date.parse(waiver.at));

/** Independence set (H2/H4): the task's owner, owners of overlapping tasks, and every repairer of the task — recomputed, never self-reported. */
const implementersOf = (run: Run, taskId: string): Set<string> => {
  const task = run.tasks.find((entry) => entry.id === taskId);
  const set = new Set<string>();
  if (task?.owner) set.add(task.owner);
  if (task) {
    for (const other of run.tasks) {
      if (other.id !== taskId && other.owner && pathsOverlap(other.files, task.files)) set.add(other.owner);
    }
  }
  for (const repair of run.quality?.repairs ?? []) if (repair.taskId === taskId) set.add(repair.by);
  return set;
};

const gateResultSatisfied = (record: GateRun | undefined): boolean =>
  record !== undefined &&
  isTerminal(record) &&
  (record.state === "passed" || (record.state === "waived" && waiverShaped(record.waiver)));

const runLevelSatisfied = (entry: { record: GateRun | undefined }): boolean => gateResultSatisfied(entry.record);

/**
 * B1 (QA round 3): every acceptance gate with its own latest record and the
 * latest record of the command gate it is bound to. An acceptance counts only
 * when BOTH are valid — the pair, never either alone (mirrors the audit).
 */
function runAcceptanceResults(run: Run): { gate: GateSpec; record: GateRun | undefined; boundSpec: GateSpec | undefined; bound: GateRun | undefined }[] {
  if (!gatesOn(run)) return [];
  return run.quality!.gates
    .filter((gate) => gate.kind === "acceptance")
    .map((gate) => {
      const boundSpec = gate.commandGateId
        ? run.quality!.gates.find((entry) => entry.id === gate.commandGateId && entry.kind === "command")
        : undefined;
      return {
        gate,
        record: latestRun(run.quality!.runs, gate.id),
        boundSpec,
        bound: boundSpec ? latestRun(run.quality!.runs, boundSpec.id) : undefined,
      };
    });
}

/**
 * Tasks whose gates may be dispatched now: pending, and with none of their
 * own gate runs still queued or running (M3: partial-active scheduling).
 */
export function dispatchableGates(run: Run): BoardTask[] {
  if (!gatesOn(run)) return [];
  const active = new Set(activeGateRuns(run).filter((entry) => entry.taskId !== null).map((entry) => entry.taskId as string));
  return pendingGates(run).filter((task) => !active.has(task.id));
}

/**
 * QA round 6 (PM ruling): ONE predicate decides delivery. finish
 * (qualityBlocksFinish) and the audit verdict (auditDelivery) both derive
 * from it, so by construction they can no longer disagree: audit pass ⇔ the
 * run can finish. Covers: all tasks done and gate-verified, acceptance pairs
 * satisfied, required gates' latest records satisfied, no queued/running
 * gate run, no unresolved blocker/high finding, no scope violation, and
 * reviewer independence. qualityStatus(run) still names WHAT the run waits on.
 */
export function deliveryGaps(run: Run): string[] {
  const quality = run.quality;
  if (!quality || !gatesOn(run)) return [];
  const gaps: string[] = [];
  for (const task of run.tasks) {
    const verification = verificationOf(run, task);
    if (task.state === "todo" || task.state === "doing") gaps.push(`${task.id}: task is ${task.state}`);
    else if (task.state === "done" && verification !== "passed" && verification !== "waived") gaps.push(`${task.id}: done but not gate-verified (${verification})`);
  }
  for (const task of run.tasks) {
    const reviewGates = quality.gates.filter((gate) => gate.required && gate.kind === "review" && gateApplies(gate, task));
    if (task.state !== "done" || reviewGates.length === 0) continue;
    const fence = fenceOf(task);
    const records = quality.runs.filter(
      (entry) =>
        isTerminal(entry) &&
        entry.taskId === task.id &&
        entry.taskRevision === fence.revision &&
        (fence.digest === undefined || fence.digest === "" || entry.digest === "" || entry.digest === fence.digest),
    );
    for (const gate of reviewGates) {
      const record = latestRun(records, gate.id);
      if (record === undefined || record.state === "stale") {
        gaps.push(`${task.id}: review gate ${gate.id} has no valid result`);
        continue;
      }
      if (record.state === "passed") {
        for (const gap of reviewCovers(run, record, task).gaps) gaps.push(`${task.id}: ${gap}`);
      } else if (record.state === "waived" && !waiverShaped(record.waiver)) {
        gaps.push(`${task.id}: review gate ${gate.id} was waived without a waiver`);
      } else if (record.state !== "waived") {
        gaps.push(`${task.id}: review gate ${gate.id} ended as ${record.state}`);
      }
    }
  }
  for (const record of quality.runs) {
    if (record.kind !== "review" || record.state !== "passed" || record.by === "plugin") continue;
    if (record.taskId !== null && implementersOf(run, record.taskId).has(record.by)) {
      gaps.push(`${record.taskId}: ${record.id} was reviewed by its implementer ${record.by}`);
    }
  }
  for (const entry of runLevelGateResults(run)) {
    if (!entry.gate.required) continue;
    const state: GateState | "missing" = entry.record?.state ?? "missing";
    if (!runLevelSatisfied(entry)) gaps.push(`run-level gate "${entry.gate.id}" not satisfied (latest: ${state})`);
  }
  for (const record of activeGateRuns(run)) gaps.push(`${record.id} is still ${record.state} for ${record.taskId ?? "the run"}`);
  for (const gate of quality.gates) {
    if (gate.kind !== "acceptance" || !gate.required) continue;
    const bound = gate.commandGateId ? quality.gates.find((entry) => entry.id === gate.commandGateId && entry.kind === "command") : undefined;
    if (!bound) {
      gaps.push(`acceptance "${gate.title}" (${gate.id}) is bound to "${gate.commandGateId ?? "nothing"}", which is not a command gate of this run`);
      continue;
    }
    const record = latestRun(quality.runs.filter((entry) => entry.gateId === gate.id), gate.id);
    if (record === undefined || !isTerminal(record) || record.state === "stale") {
      gaps.push(`acceptance "${gate.title}" (${gate.id}) has no valid result`);
      continue;
    }
    if (!gateResultSatisfied(record)) {
      if (record.state === "infra-error") gaps.push(`acceptance "${gate.title}" (${gate.id}) hit an infra error`);
      else if (record.state === "waived") gaps.push(`acceptance "${gate.title}" (${gate.id}) was waived without a waiver`);
      else gaps.push(`acceptance "${gate.title}" (${gate.id}) ${record.state}`);
      continue;
    }
    const command = latestRun(quality.runs.filter((entry) => entry.gateId === bound.id), bound.id);
    const commandState: GateState | "missing" = command === undefined || !isTerminal(command) || command.state === "stale" ? "missing" : command.state;
    if (commandState === "missing") gaps.push(`acceptance "${gate.title}" (${gate.id}): bound command gate ${bound.id} has no valid result`);
    else if (!gateResultSatisfied(command!)) {
      gaps.push(
        command!.state === "waived"
          ? `acceptance "${gate.title}" (${gate.id}): bound command gate ${bound.id} was waived without a waiver`
          : `acceptance "${gate.title}" (${gate.id}): bound command gate ${bound.id} is ${command!.state}`,
      );
    }
  }
  const inScope = run.tasks.filter((task) => task.state !== "dropped").flatMap((task) => task.files);
  const scope: QualityScope = { inScope, outOfScope: [...(run.brief?.outOfScope ?? []), ...(quality.outOfScope ?? [])], forbidden: forbiddenOf(run) };
  const released = quality.allowedArtifacts ?? [];
  const isReleased = (path: string): boolean => released.some((pattern) => matchPath(pattern, path) || matchPath(path, pattern));
  for (const entry of quality.evidence) {
    if (entry === null || typeof entry !== "object") continue; // QA round 7: junk-safe
    if (entry.kind !== "changed-paths") continue;
    let paths: string[] | null = null;
    try {
      const parsed: unknown = JSON.parse(entry.content ?? "");
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) paths = parsed as string[];
    } catch {
      paths = null;
    }
    if (paths === null) {
      gaps.push(`changed-paths evidence ${entry.id} is malformed`);
      continue;
    }
    for (const path of paths) {
      const classification = classifyPath(path, scope);
      if (classification === "illegal") gaps.push(`${path} is illegal (escapes the workspace)`);
      else if (classification === "forbidden") gaps.push(`${path} is forbidden`);
      else if (classification === "out-of-scope" && !isReleased(path)) gaps.push(`${path} is out of scope`);
    }
  }
  const findings = countFindings(quality.runs);
  if (findings.blocker + findings.high > 0) gaps.push(`${findings.blocker + findings.high} unresolved blocker/high finding(s)`);
  for (const gate of quality.gates) {
    if (gate.kind === "acceptance" || !gate.required || gate.applies === undefined) continue;
    if (!quality.runs.some((record) => record.gateId === gate.id)) gaps.push(`gate "${gate.id}" has no results`);
  }
  return gaps;
}

/**
 * v1.2 (architect ruling A): the ONE delivery evaluator. finish
 * (qualityBlocksFinish) and the audit verdict (auditDelivery) both derive
 * from it, so by construction they cannot disagree. It must not call
 * deliverySatisfied/qualityBlocksFinish (recursion guard), and its only
 * inputs are the run's records — `now` never influences a verdict here.
 */
function evaluateDelivery(run: Run): { verdict: DeliveryAudit["verdict"]; gaps: string[] } {
  if (!gatesOn(run)) return { verdict: "fail", gaps: ["quality gates are off"] };
  const gaps = deliveryGaps(run);
  // S1-a: the run is never delivered while its stored or derived status is
  // needs-human — a protocol breach needs a person, not a pass.
  const needsHuman = run.quality!.status === "needs-human" || qualityStatus(run) === "needs-human";
  return { verdict: needsHuman ? "needs-human" : gaps.length === 0 ? "pass" : "fail", gaps };
}

/** v1.2: the single delivery predicate — ungated runs deliver by definition. */
export const deliverySatisfied = (run: Run): boolean => !gatesOn(run) || evaluateDelivery(run).verdict === "pass";

/** v1.2: finish blocks iff the single delivery predicate says not satisfied. */
export const qualityBlocksFinish = (run: Run): boolean => !deliverySatisfied(run);

/** Recompute and persist the display verification for one task from its records. */
function recomputeVerification(run: Run, task: BoardTask, now: string): TaskVerification {
  const v = task.verification;
  const fence = fenceOf(task);
  const quality = run.quality!;
  const records = quality.runs.filter((entry) => isTerminal(entry) && entry.taskId === task.id && atFence(entry, fence));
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

/**
 * v1.2 (B) + QA round 7 (Blocker): the ONE finding-shape scan shared by live
 * ingress (applyGateResult) and persisted normalize (normalizeQuality).
 * `findings` is well-formed only when absent, or an array whose every entry
 * is a non-null object carrying a legal severity. Anything else — non-array
 * containers (object/number/string), null/undefined/primitive entries, junk
 * severities — fails the record closed (invalid + malformed-finding). It
 * must never crash a downstream consumer nor silently pass.
 */
const severityMalformed = (findings: unknown): boolean => {
  if (findings === undefined) return false;
  if (!Array.isArray(findings)) return true;
  return findings.some((item) => {
    if (item === null || typeof item !== "object") return true;
    const severity = (item as { severity?: unknown }).severity;
    if (severity !== "blocker" && severity !== "high" && severity !== "medium" && severity !== "low") return true;
    // QA round 8 (Blocker): `resolved` accepts booleans only. Anything else
    // ("true"/1/{}/[]/null/undefined) is a protocol malformation AND counts
    // as unresolved — the old truthy `if (finding.resolved) continue` made
    // "true"/1/{}/[] silently pass (live and persisted diverged).
    const resolved = (item as { resolved?: unknown }).resolved;
    return typeof resolved !== "boolean";
  });
};

// QA round 7 (High): routing keys shared by verificationOf/statusFor/
// requestRepair — a record carrying one of these is a protocol breach that
// only a human can clear; a bare invalid (no reason) is a repairable scope
// breach that routes like a plain failure.
const MALFORMED_REASONS: readonly string[] = ["malformed-finding", "malformed-waiver", "malformed-applies", "malformed-state"];
const malformedRecord = (record: GateRun): boolean => record.state === "invalid" && record.invalidReason !== undefined && MALFORMED_REASONS.includes(record.invalidReason);

/** QA round 7 (Blocker) companion: storage sanitizer — keeps diagnostics
 * (raw surviving entries) while guaranteeing consumers an array of objects
 * only, so audit/normalize/count never throw on stored shapes. */
const findingsSanitized = (findings: unknown): Finding[] | undefined => {
  if (findings === undefined) return undefined;
  if (!Array.isArray(findings)) return [];
  return findings.filter((item): item is Finding => item !== null && typeof item === "object");
};

/** QA round 7 low (accepted): live evidence must coerce, never throw. */
const evidenceIds = (evidence: unknown): string[] =>
  Array.isArray(evidence) ? evidence.filter((id): id is string => typeof id === "string") : [];

/**
 * v1.2 (B): live ingress normalization — runs BEFORE the replay comparison so
 * a replayed malformed result stays idempotent. The persisted path
 * (normalizeQuality) shares severityMalformed but also invalidates unshaped
 * waivers; a live waive with an unshaped summary stays "waived" here and
 * derives needs-human downstream (v1.2 D, round-5 ruling).
 */
const normalizedLiveState = (input: GateResultInput): { state: GateState; invalidReason?: GateRun["invalidReason"] } => {
  if (severityMalformed(input.findings)) return { state: "invalid", invalidReason: "malformed-finding" };
  // v1.2 (B) + QA round 8 (medium ②): an unknown gate state is a protocol
  // malformation, not a repairable breach — it waits for a human.
  if (!GATE_STATES.includes(input.state as GateState)) return { state: "invalid", invalidReason: "malformed-state" };
  return { state: input.state };
};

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
  // B2: a fence that pins a digest rejects results that do not prove the same
  // digest — an empty or omitted digest is not a wildcard.
  if (fence.digest !== undefined && fence.digest !== "" && input.digest !== fence.digest) {
    return { run, rejected: "stale" };
  }

  const runs = [...quality.runs];
  // v1.2 (B): normalize the incoming result BEFORE the replay comparison —
  // a replayed malformed result stays idempotent, and a junk severity can
  // never pass through as its original state.
  const norm = normalizedLiveState(input);
  const existing = openRecord(quality, input);
  if (existing) {
    const at = runs.findIndex((entry) => entry.id === existing.id);
    runs[at] = {
      ...existing,
      state: norm.state,
      invalidReason: norm.invalidReason,
      by: input.by ?? existing.by,
      finishedAt: now,
      exitCode: input.exitCode,
      durationMs: input.durationMs,
      digest: input.digest ?? existing.digest,
      summary: input.summary ?? existing.summary,
      evidence: [...new Set([...existing.evidence, ...evidenceIds(input.evidence)])],
      findings: findingsSanitized(input.findings) ?? existing.findings,
      findingsRaw: Array.isArray(input.findings) ? [...input.findings] : existing.findingsRaw,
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
    // H5: an exact replay of an already-recorded result is a silent no-op —
    // same gate, task, revision, digest, outcome, author and payload, whichever
    // seq it replays.
    const digest = input.digest ?? "";
    const evidence = evidenceIds(input.evidence).sort();
    const findings = JSON.stringify(findingsSanitized(input.findings) ?? []);
    const replay = runs.some(
      (entry) =>
        entry.gateId === input.gateId &&
        entry.taskId === input.taskId &&
      entry.taskRevision === input.taskRevision &&
      entry.digest === digest &&
      entry.state === norm.state &&
        entry.by === (input.by ?? "plugin") &&
        entry.summary === (input.summary ?? "") &&
        JSON.stringify([...entry.evidence].sort()) === JSON.stringify(evidence) &&
        JSON.stringify(entry.findings) === findings,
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
      state: norm.state,
      invalidReason: norm.invalidReason,
      by: input.by ?? "plugin",
      startedAt: now,
      finishedAt: now,
      exitCode: input.exitCode,
      durationMs: input.durationMs,
      summary: input.summary ?? "",
      evidence: evidenceIds(input.evidence),
      findings: findingsSanitized(input.findings) ?? [],
      findingsRaw: Array.isArray(input.findings) ? [...input.findings] : undefined,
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
 * repair budget is spent; a malformed record (invalid) anywhere — required or
 * optional, latest or superseded (v1.2 B) — also needs a human; otherwise
 * active.
 */
function statusFor(run: Run): Exclude<QualityStatus, "off"> {
  const quality = run.quality!;
  // v1.2 (B) + QA round 7 (High): a MALFORMED record — any malformed-*
  // invalidReason, required or optional, latest or superseded — is a
  // protocol breach that needs a human. A bare invalid (scope breach, no
  // reason) is repairable: it routes as failed (verificationOf and
  // requestRepair), never here.
  if (quality.runs.some((entry) => entry.state === "invalid" && entry.invalidReason !== undefined)) return "needs-human";
  const pending = pendingGates(run);
  for (const task of pending) {
    const fence = fenceOf(task);
    const records = quality.runs.filter((entry) => isTerminal(entry) && entry.taskId === task.id && atFence(entry, fence));
    for (const gate of quality.gates.filter((entry) => entry.required && entry.kind !== "acceptance" && gateApplies(entry, task))) {
      const record = latestRun(records, gate.id);
      if (record?.state === "infra-error") return "needs-human";
      if (gate.kind === "review" && (record?.state === "failed" || record?.state === "invalid")) return "needs-human";
      // B2: a waiver without a shape-valid waiver object is a protocol violation.
      if (record?.state === "waived" && !waiverShaped(record.waiver)) return "needs-human";
    }
  }
  // QA round 3: an infra error or a waiver-protocol breach on any required
  // run-level gate or acceptance needs a human, like its task-level peers.
  for (const entry of [...runLevelGateResults(run), ...runAcceptanceResults(run)]) {
    if (!entry.gate.required) continue;
    const pair = entry as { record: GateRun | undefined; bound?: GateRun | undefined };
    const records: (GateRun | undefined)[] = pair.bound === undefined ? [pair.record] : [pair.record, pair.bound];
    if (records.some((record) => record?.state === "infra-error")) return "needs-human";
    if (records.some((record) => record?.state === "waived" && !waiverShaped(record.waiver))) return "needs-human";
  }
  // B2 (QA round 3, PM ruling): while blocked with nothing dispatchable, the
  // status names what the run waits on — the S2 run-level gate executor reads it.
  if (pending.length === 0) {
    if (activeGateRuns(run).length > 0) {
      // A verdict is still being formed: the kind follows the active record's
      // attribution (null taskId = run-level).
      return activeGateRuns(run).some((entry) => entry.taskId === null) ? "awaiting-run-gates" : "awaiting-task-gates";
    }
    const blocked =
      runLevelGateResults(run).some((entry) => entry.gate.required && !runLevelSatisfied(entry)) ||
      runAcceptanceResults(run).some((entry) => entry.gate.required && !(gateResultSatisfied(entry.record) && gateResultSatisfied(entry.bound)));
    if (blocked) return "awaiting-run-gates";
    return quality.status === "passed" ? "passed" : "active";
  }
  // M1: the budget is only consumed by an actual repair; a task that is still
  // waiting for its first gate results must not look exhausted (or gated) here.
  if (dispatchableGates(run).length > 0) return quality.status === "passed" ? "passed" : "active";
  return "awaiting-task-gates";
}

/**
 * Pure status derive (QA round 3 B2): what the stored status would be for this
 * run right now. lets the S2 run-level executor (and tests) read the wait kind
 * without mutating anything.
 */
export const qualityStatus = (run: Run): QualityStatus => (gatesOn(run) ? statusFor(run) : "off");

const needsHuman = (run: Run, now: string): Run => ({
  ...run,
  updatedAt: now,
  quality: { ...run.quality!, status: "needs-human" },
});

/**
 * R3/§3.5: review rejections and infra errors always need a human and never
 * touch the budget; only a command failure inside the budget produces a
 * repair. The cause must cite a real failed/invalid gate run of this task at
 * its current fence (H3) — anything else (empty cause, someone else's record,
 * a stale revision, a wrong digest, a passed record) fails closed without
 * spending the budget.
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
  // H3: validate the cited record — right task, current fence, failed/invalid.
  const record = cause.gateRunId ? run.quality.runs.find((entry) => entry.id === cause.gateRunId) : undefined;
  const fence = fenceOf(task);
  const cited =
    record !== undefined &&
    record.taskId === taskId &&
    atFence(record, fence) &&
    // QA round 7 (High): malformed-* records are not repairable — they route
    // needs-human via the `!cited` guard below; only a bare invalid (scope
    // breach) repairs like a plain failure.
    (record.state === "failed" || (record.state === "invalid" && !record.invalidReason));
  const emptyCause = !cause.gateRunId && !(cause.findingIds && cause.findingIds.length > 0);
  if (!cited || emptyCause) {
    return { run: needsHuman(run, now), action: "needs-human" };
  }
  const gate = record ? run.quality.gates.find((entry) => entry.id === record.gateId) : undefined;
  // Review rejections still need a human (§8-5) even though the citation is valid.
  if (gate?.kind === "review") {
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
    if (!Array.isArray(record.findings)) continue; // QA round 7: junk-safe
    for (const finding of record.findings) {
      if (finding === null || typeof finding !== "object") continue;
      // QA round 8 (Blocker): strict boolean — "true"/1/{}/[] count as
      // UNRESOLVED here (conservative), matching the malformed routing above.
      if (finding.resolved === true) continue;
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
      } else if (record.state === "waived" && !waiverShaped(record.waiver)) {
        const gap = `${task.id}: review gate ${gate.id} was waived without a waiver`;
        violations.push(gap);
        tasks.find((entry) => entry.id === task.id)?.gaps.push(gap);
      } else if (record.state !== "waived") {
        const gap = `${task.id}: review gate ${gate.id} ended as ${record.state}`;
        violations.push(gap);
        tasks.find((entry) => entry.id === task.id)?.gaps.push(gap);
      }
    }
  }

  // Independence (H2/H4): recomputed from the run's own data, never from a
  // self-reported flag. A reviewer inside the implementer set fails the audit;
  // a re-review by a prior reviewer (§8-5) passes but is marked best-effort.
  for (const record of quality?.runs ?? []) {
    if (record.kind !== "review" || record.state !== "passed" || record.by === "plugin") continue;
    const taskId = record.taskId;
    if (taskId === null) {
      if (record.independence === "best-effort") {
        warnings.push(`run-level review ${record.id} by ${record.by} is best-effort (no fresh reviewer was available)`);
      }
      continue;
    }
    if (implementersOf(run, taskId).has(record.by)) {
      violations.push(`${taskId}: ${record.id} was reviewed by its implementer ${record.by}`);
      continue;
    }
    const prior = (quality?.runs ?? []).some(
      (other) => other.id !== record.id && other.kind === "review" && other.taskId === taskId && other.by === record.by,
    );
    if (prior) warnings.push(`${taskId}: ${record.id} re-reviewed by ${record.by} (best-effort: no fresh reviewer was available)`);
  }

  // B1: run-level gates are judged here, from each gate's latest record at
  // run level — a task's verification never stands in for them.
  const coverage: DeliveryAudit["coverage"] = [];
  for (const entry of runLevelGateResults(run)) {
    if (!entry.gate.required) continue;
    const state: GateState | "missing" = entry.record?.state ?? "missing";
    coverage.push({ criterion: entry.gate.title, gateId: entry.gate.id, state });
    if (!runLevelSatisfied(entry)) violations.push(`run-level gate "${entry.gate.id}" not satisfied (latest: ${state})`);
  }

  // B1: a queued/running gate run means a verdict is still being formed — the
  // audit cannot pass while one is open.
  for (const record of activeGateRuns(run)) {
    violations.push(`${record.id} is still ${record.state} for ${record.taskId ?? "the run"}`);
  }

  // Acceptance coverage (B3): each acceptance is judged together with the
  // latest state of the command gate it is bound to.
  for (const gate of quality?.gates ?? []) {
    if (gate.kind !== "acceptance" || !gate.required) continue;
    const bound = gate.commandGateId ? quality!.gates.find((entry) => entry.id === gate.commandGateId && entry.kind === "command") : undefined;
    if (!bound) {
      violations.push(`acceptance "${gate.title}" (${gate.id}) is bound to "${gate.commandGateId ?? "nothing"}", which is not a command gate of this run`);
      coverage.push({ criterion: gate.title, gateId: gate.id, state: "missing" });
      continue;
    }
    const record = latestRun(quality!.runs.filter((entry) => entry.gateId === gate.id), gate.id);
    const state: GateState | "missing" = record === undefined || !isTerminal(record) || record.state === "stale" ? "missing" : record.state;
    coverage.push({ criterion: gate.title, gateId: gate.id, state });
    if (state === "missing") violations.push(`acceptance "${gate.title}" (${gate.id}) has no valid result`);
    else if (record!.state === "infra-error") {
      violations.push(`acceptance "${gate.title}" (${gate.id}) hit an infra error`);
    } else if (record!.state === "failed" || record!.state === "invalid") violations.push(`acceptance "${gate.title}" (${gate.id}) ${record!.state}`);
    else if (record!.state === "waived" && !waiverShaped(record!.waiver)) violations.push(`acceptance "${gate.title}" (${gate.id}) was waived without a waiver`);
    else {
      // QA round 4 (B1): the acceptance's own record is satisfied (passed or a
      // valid waiver) — its bound command must satisfy the SAME predicate, the
      // one finish uses. No second, looser or stricter, rule.
      const command = latestRun(quality!.runs.filter((entry) => entry.gateId === bound.id), bound.id);
      const commandState: GateState | "missing" = command === undefined || !isTerminal(command) || command.state === "stale" ? "missing" : command.state;
      if (commandState === "missing") violations.push(`acceptance "${gate.title}" (${gate.id}): bound command gate ${bound.id} has no valid result`);
      else if (!gateResultSatisfied(command!)) {
        violations.push(
          command!.state === "waived"
            ? `acceptance "${gate.title}" (${gate.id}): bound command gate ${bound.id} was waived without a waiver`
            : `acceptance "${gate.title}" (${gate.id}): bound command gate ${bound.id} is ${command!.state}`,
        );
      }
    }
  }

  // Changed paths (B2): malformed captures fail; out-of-scope fails unless the
  // team allowlisted the path; protected zones never release; illegal always fails.
  const changedPaths: DeliveryAudit["changedPaths"] = [];
  const blocked: string[] = [];
  const released = quality?.allowedArtifacts ?? [];
  const isReleased = (path: string): boolean => released.some((pattern) => matchPath(pattern, path) || matchPath(path, pattern));
  for (const entry of quality?.evidence ?? []) {
    if (entry === null || typeof entry !== "object") continue; // QA round 7: junk-safe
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

  // Required task-level gates with no results at all (run-level gates are
  // handled by the B1 block above).
  for (const gate of quality?.gates ?? []) {
    if (gate.kind === "acceptance" || !gate.required || gate.applies === undefined) continue;
    if (!quality!.runs.some((record) => record.gateId === gate.id)) violations.push(`gate "${gate.id}" has no results`);
  }
  // Non-blocking gate failures are warnings.
  for (const record of quality?.runs ?? []) {
    const gate = quality!.gates.find((entry) => entry.id === record.gateId);
    const task = record.taskId === null ? undefined : run.tasks.find((entry) => entry.id === record.taskId);
    const superseded = task !== undefined && verificationOf(run, task) === "passed";
    const optionalish = gate?.required === false || superseded;
    // QA round 7 (Medium): a malformed record is never "non-blocking" — the
    // status routes it needs-human, so the copy must say so. Verdict stays
    // single-sourced from evaluateDelivery below; this is display only.
    if (record.state === "invalid" && record.invalidReason !== undefined && optionalish) {
      violations.push(`gate ${record.gateId} malformed (${record.invalidReason}) — needs-human`);
    } else if ((record.state === "failed" || record.state === "invalid") && optionalish) {
      warnings.push(`gate ${record.gateId} failed (non-blocking)`);
    }
  }

  // v1.2 (architect ruling A): the verdict derives from the ONE evaluator;
  // the section pushes above only enrich the display (deduped union) and can
  // never flip the verdict — audit pass ⇔ deliverySatisfied, by construction.
  const evaluate = evaluateDelivery(run);
  for (const gap of evaluate.gaps) if (!violations.includes(gap)) violations.push(gap);
  const verdict: DeliveryAudit["verdict"] = !enabled ? "fail" : evaluate.verdict;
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
    if (entry === null || typeof entry !== "object") continue; // QA round 7: junk-safe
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
  } else if (
    (quality.status === "active" || quality.status === "awaiting-task-gates" || quality.status === "awaiting-run-gates") &&
    prev?.status === "needs-human"
  ) {
    events.push({ component: "gates", action: "resume", direction: "out", from: "plugin", to: [], subject: "quality", note: "back to active" });
  }
  return events;
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

/** GateApplies is order-insensitive (gateApplies uses membership/prefix tests), so identity compares sort, dedupe, and canonically order keys (QA round 5, Medium). */
const sanitizeApplies = (applies: GateSpec["applies"]): GateSpec["applies"] => {
  if (applies === undefined || applies === null || typeof applies !== "object") return undefined;
  const list = (values: unknown): string[] | undefined =>
    Array.isArray(values) && values.every((item) => typeof item === "string") ? [...new Set(values as string[])] : undefined;
  const files = list(applies.files);
  const roles = list(applies.roles);
  if (files === undefined && roles === undefined) return undefined;
  return { ...(files !== undefined ? { files } : {}), ...(roles !== undefined ? { roles } : {}) };
};
const canonicalApplies = (applies: GateSpec["applies"]): string => {
  const clean = sanitizeApplies(applies);
  return JSON.stringify({
    files: clean?.files === undefined ? null : [...clean.files].sort(),
    roles: clean?.roles === undefined ? null : [...clean.roles].sort(),
  });
};

/**
 * QA round 6 (Blocker ③): a junk applies spec is a declaration error —
 * resolveGates throws on it; a persisted one normalizes to missing (and the
 * gate then needs a run-level record, so task records can never release it).
 */
const appliesMalformed = (applies: GateSpec["applies"]): boolean => {
  if (applies === undefined) return false;
  if (applies === null || typeof applies !== "object" || Array.isArray(applies)) return true;
  const spec = applies as { files?: unknown; roles?: unknown };
  const valid = (values: unknown): boolean => Array.isArray(values) && values.every((item) => typeof item === "string");
  const keys = Object.keys(spec);
  return keys.length === 0 || keys.some((key) => key !== "files" && key !== "roles") || (spec.files !== undefined && !valid(spec.files)) || (spec.roles !== undefined && !valid(spec.roles));
};

/** The ONE GateSpec normalization, shared by resolveGates and normalizeQuality (QA round 6, PM ruling). */
const normalizeGateSpec = (input: GateSpec): GateSpec => ({
  ...input,
  title: typeof input.title === "string" && input.title.trim() ? clip(input.title.trim()) : clip(input.id ?? ""),
  required: input.required !== false,
  applies: appliesMalformed(input.applies) ? undefined : sanitizeApplies(input.applies),
  timeoutMs: Math.min(Math.max(typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) ? input.timeoutMs : DEFAULT_TIMEOUT_MS, 1), MAX_TIMEOUT_MS),
});

/** Maps legacy shapes onto the §3.2 contract so old runs stay readable. */
export function normalizeQuality(quality: unknown): RunQuality {
  const q = (typeof quality === "object" && quality !== null ? quality : {}) as Record<string, unknown>;
  const budget = (typeof q.budget === "object" && q.budget !== null ? q.budget : {}) as Record<string, unknown>;
  // QA round 6 (Blocker ③): persisted gates go through the SAME normalization
  // as resolveGates — junk applies become missing (run-level, unsatisfiable by
  // task records), and title/required/timeoutMs normalize identically.
  const gates = (Array.isArray(q.gates) ? q.gates : []).map((entry) => normalizeGateSpec(entry as GateSpec));
  const kindOf = (gateId: unknown): GateKind =>
    gates.find((gate) => gate.id === gateId)?.kind ?? "command";
  const runs = (Array.isArray(q.runs) ? q.runs : []).map((entry) => {
    const record = entry as Record<string, unknown>;
    const findings = (Array.isArray(record.findings) ? record.findings : [])
      .filter((item) => item !== null && typeof item === "object") // QA round 7: junk-safe before property access
      .map((item) => {
      const finding = item as Record<string, unknown>;
      // QA round 6 (Blocker ②): an unknown severity no longer escalates — the
      // raw value is kept as diagnostics and the RECORD becomes invalid
      // (checked below), identically on the live path.
      return {
        ...finding,
        severity: finding.severity as Finding["severity"],
        problem: typeof finding.problem === "string" ? finding.problem : String(finding.message ?? ""),
        resolved: finding.resolved === true,
      } as Finding;
    });
    // v1.2 (B/D): the persisted path shares severityMalformed with live
    // ingress; a malformed waiver/severity fails the record closed with a
    // DERIVED invalidReason (unknown incoming reasons are dropped and
    // re-derived from record shape — never self-reported).
    const malformedWaiver = record.state === "waived" && !waiverShaped(record.waiver as GateRun["waiver"]);
    const malformedFinding = !malformedWaiver && severityMalformed(record.findings);
    const unknownState = !GATE_STATES.includes(record.state as GateState);
    // QA round 7 (High): carry a known malformed-* reason across re-normalize
    // so routing cannot flip when a record passes through normalize twice.
    const carried =
      record.state === "invalid" && typeof record.invalidReason === "string" && MALFORMED_REASONS.includes(record.invalidReason)
        ? (record.invalidReason as GateRun["invalidReason"])
        : undefined;
    const invalidReason: GateRun["invalidReason"] = malformedWaiver
      ? "malformed-waiver"
      : malformedFinding
        ? "malformed-finding"
        : // QA round 8 (medium ②): an unknown gate state is its own
          // malformation — the reason survives re-normalize via `carried`.
          unknownState
          ? "malformed-state"
          : carried;
    // H6: legacy records may miss structural fields — fill them (fail-closed:
    // a record without a usable state is invalid, not passed).
    const seq = typeof record.seq === "number" && Number.isFinite(record.seq) ? record.seq : 0;
    const waiverOk = waiverShaped(record.waiver as GateRun["waiver"]);
    return {
      ...record,
      seq,
      id: typeof record.id === "string" && record.id ? record.id : `G${seq}`,
      taskId: record.taskId === null || typeof record.taskId === "string" ? record.taskId : null,
      taskRevision: typeof record.taskRevision === "number" && Number.isFinite(record.taskRevision) ? record.taskRevision : 0,
      state: malformedWaiver || malformedFinding || unknownState ? "invalid" : (record.state as GateState),
      invalidReason,
      waiver: waiverOk ? (record.waiver as GateRun["waiver"]) : undefined,
      kind: kindOf(record.gateId),
      digest: typeof record.digest === "string" ? record.digest : "",
      summary: typeof record.summary === "string" ? record.summary : "",
      by: typeof record.by === "string" && record.by ? record.by : typeof record.agentId === "string" && record.agentId ? record.agentId : "plugin",
      startedAt: typeof record.startedAt === "string" ? record.startedAt : "",
      evidence: Array.isArray(record.evidence) ? record.evidence : [],
      findings,
      // QA round 8 (low): carry raw diagnostics through re-normalize.
      findingsRaw: Array.isArray(record.findingsRaw) ? record.findingsRaw : undefined,
    };
  }) as GateRun[];
  const evidence = (Array.isArray(q.evidence) ? q.evidence : [])
    .filter((item) => item !== null && typeof item === "object") // QA round 7: junk-safe
    .map((item) => {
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
      max: typeof budget.max === "number" && Number.isFinite(budget.max) && budget.max >= 0 ? budget.max : MAX_REPAIRS,
      used: typeof budget.used === "number" && Number.isFinite(budget.used) && budget.used >= 0 ? budget.used : 0,
    },
    status:
      base.status === "off" ||
      base.status === "needs-human" ||
      base.status === "passed" ||
      base.status === "awaiting-task-gates" ||
      base.status === "awaiting-run-gates"
        ? base.status
        : "active",
  };
}
