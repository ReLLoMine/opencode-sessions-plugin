import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import {
  normalizeApiSession,
  oneLine,
  resolveAgentSessionsPath,
  resolveUserPath,
  type SessionsContextLike,
  type SessionsPluginOptions,
  type SessionSummary,
} from "./core.ts";

export const WATCH_INTERVAL_DEFAULT_MS = 20_000;
export const WATCH_TIMEOUT_DEFAULT_MS = 2 * 60 * 60 * 1000;

export interface SessionObservation {
  busy?: number;
  idle?: number;
  updated?: number;
  outcome?: string;
  archived?: number;
  title?: string;
}

export interface WatchRecord {
  targetID: string;
  initiatorID: string;
  title?: string;
  promptedAt: number;
  deadlineAt: number;
  baselineIdle?: number;
  baselineBusy?: number;
  baselineOutcome?: string;
  baselineUpdated?: number;
  sawBusy: boolean;
  notified: boolean;
  phase: "waiting" | "done";
}

export type WatchDecision =
  | { action: "wait"; record: WatchRecord }
  | { action: "notify_idle"; record: WatchRecord; outcome: string; message: string }
  | { action: "notify_timeout"; record: WatchRecord; message: string }
  | { action: "drop"; record: WatchRecord; reason: "self" | "already_notified" };

function observationFromSummary(s: SessionSummary | undefined): SessionObservation {
  if (!s) return {};
  return {
    busy: s.busy,
    idle: s.idle,
    updated: s.updated,
    outcome: s.outcome,
    archived: s.archived,
    title: s.title,
  };
}

export function createWatchRecord(input: {
  targetID: string;
  initiatorID: string;
  title?: string;
  promptedAt: number;
  timeoutMs?: number;
  baseline?: SessionObservation;
}): WatchRecord {
  const timeoutMs =
    typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? input.timeoutMs
      : WATCH_TIMEOUT_DEFAULT_MS;
  const baseline = input.baseline ?? {};
  const record: WatchRecord = {
    targetID: oneLine(input.targetID),
    initiatorID: oneLine(input.initiatorID),
    promptedAt: input.promptedAt,
    deadlineAt: input.promptedAt + timeoutMs,
    sawBusy: false,
    notified: false,
    phase: "waiting",
  };
  const title = oneLine(input.title) || oneLine(baseline.title);
  if (title) record.title = title;
  if (baseline.idle !== undefined) record.baselineIdle = baseline.idle;
  if (baseline.busy !== undefined) record.baselineBusy = baseline.busy;
  if (baseline.outcome !== undefined) record.baselineOutcome = baseline.outcome;
  if (baseline.updated !== undefined) record.baselineUpdated = baseline.updated;
  return record;
}

export function formatWatchIdleMessage(record: WatchRecord, outcome: string): string {
  const title = oneLine(record.title) || record.targetID;
  const out = oneLine(outcome) || "unknown";
  return (
    `[sessions] Делегированная сессия «${title}» (${record.targetID}) завершила работу: outcome=${out}. ` +
    "Проверь результат (sessions_status) и реши, что сообщить в чат."
  );
}

export function formatWatchTimeoutMessage(record: WatchRecord): string {
  const title = oneLine(record.title) || record.targetID;
  const minutes = Math.max(1, Math.round((record.deadlineAt - record.promptedAt) / 60_000));
  return (
    `[sessions] Не дождался завершения делегированной сессии «${title}» (${record.targetID}) ` +
    `за ${minutes} мин. Проверь sessions_status и реши, что сообщить в чат.`
  );
}

export function isBusyObservation(obs: SessionObservation): boolean {
  return obs.busy !== undefined && (obs.idle === undefined || obs.busy > obs.idle);
}

/**
 * Pure watcher state transition:
 * - wait for busy after prompt, then wait for idle > busy (or idle after prompt);
 * - already-idle target without new idle/outcome update does not notify prematurely;
 * - timeout after deadline => exactly one timeout notification;
 * - after notification phase=done/notified=true (additional ticks drop).
 */
export function advanceWatchRecord(recordRaw: WatchRecord, obs: SessionObservation, now: number): WatchDecision {
  const record: WatchRecord = { ...recordRaw };
  if (record.phase === "done" || record.notified) return { action: "drop", record, reason: "already_notified" };
  if (!record.targetID || !record.initiatorID) return { action: "drop", record, reason: "self" };
  if (record.targetID === record.initiatorID) return { action: "drop", record, reason: "self" };

  const title = oneLine(obs.title);
  if (title) record.title = title;

  const busy = isBusyObservation(obs);
  if (busy) {
    record.sawBusy = true;
    if (now >= record.deadlineAt) {
      record.notified = true;
      record.phase = "done";
      return { action: "notify_timeout", record, message: formatWatchTimeoutMessage(record) };
    }
    return { action: "wait", record };
  }

  const idleKnown = obs.idle !== undefined;
  if (idleKnown) {
    const idleAfterPrompt = obs.idle! >= record.promptedAt;
    const idleChanged =
      record.baselineIdle !== undefined && obs.idle! > record.baselineIdle;
    const outcomeChanged =
      record.baselineOutcome !== undefined &&
      obs.outcome !== undefined &&
      obs.outcome !== record.baselineOutcome &&
      obs.idle !== record.baselineIdle;
    const completed = record.sawBusy || idleAfterPrompt || idleChanged || outcomeChanged;
    if (completed) {
      record.sawBusy = true;
      record.notified = true;
      record.phase = "done";
      const outcome = oneLine(obs.outcome) || "unknown";
      return { action: "notify_idle", record, outcome, message: formatWatchIdleMessage(record, outcome) };
    }
  }

  if (now >= record.deadlineAt) {
    record.notified = true;
    record.phase = "done";
    return { action: "notify_timeout", record, message: formatWatchTimeoutMessage(record) };
  }
  return { action: "wait", record };
}

// ------------------------------------------------------------- persistence

export interface WatchersFileData {
  version: 1;
  updatedAt: number;
  watchers: Record<string, WatchRecord>;
}

export function resolveWatchersPath(
  projectDir: string,
  options: SessionsPluginOptions = {},
  home: string = homedir(),
): string {
  const base = oneLine(projectDir) || process.cwd();
  const explicit = typeof options.watchersFile === "string" ? options.watchersFile.trim() : "";
  if (explicit) return resolveUserPath(explicit, base, home) || join(base, "session-watchers.json");
  return join(dirname(resolveAgentSessionsPath(base, options, home)), "session-watchers.json");
}

function normalizeWatchRecord(raw: unknown): WatchRecord | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const targetID = oneLine(r.targetID);
  const initiatorID = oneLine(r.initiatorID);
  const promptedAt = Number(r.promptedAt);
  const deadlineAt = Number(r.deadlineAt);
  if (!targetID || !initiatorID || !Number.isFinite(promptedAt) || !Number.isFinite(deadlineAt)) return undefined;
  const rec: WatchRecord = {
    targetID,
    initiatorID,
    promptedAt,
    deadlineAt,
    sawBusy: r.sawBusy === true,
    notified: r.notified === true,
    phase: r.phase === "done" ? "done" : "waiting",
  };
  const title = oneLine(r.title);
  if (title) rec.title = title;
  for (const k of ["baselineIdle", "baselineBusy", "baselineUpdated"] as const) {
    const v = Number(r[k]);
    if (r[k] !== undefined && Number.isFinite(v)) rec[k] = v;
  }
  if (typeof r.baselineOutcome === "string" && r.baselineOutcome.trim()) rec.baselineOutcome = r.baselineOutcome.trim();
  return rec;
}

export function readWatchersFile(filePath: string): Record<string, WatchRecord> {
  const out: Record<string, WatchRecord> = {};
  if (!filePath || !existsSync(filePath)) return out;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    const map = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, any>).watchers : undefined;
    if (!map || typeof map !== "object" || Array.isArray(map)) return out;
    for (const [key, value] of Object.entries(map)) {
      const rec = normalizeWatchRecord(value);
      if (!rec || rec.phase !== "waiting" || rec.notified) continue;
      out[key] = rec;
    }
  } catch {
    return {};
  }
  return out;
}

export function writeWatchersFileAtomic(filePath: string, records: Map<string, WatchRecord>, now: number = Date.now()): void {
  const watchers: Record<string, WatchRecord> = {};
  for (const [key, rec] of records) {
    if (rec.phase === "waiting" && !rec.notified) watchers[key] = rec;
  }
  const data: WatchersFileData = { version: 1, updatedAt: now, watchers };
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.session-watchers.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    renameSync(tmp, filePath);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw e;
  }
}

// --------------------------------------------------------------- manager

export interface WatchSessionApi {
  get?: (input: { sessionID: string }) => Promise<any>;
  prompt?: (input: any) => Promise<any>;
}

export interface WatcherOptions {
  session?: WatchSessionApi;
  persistFile?: string;
  persist?: boolean;
  intervalMs?: number;
  timeoutMs?: number;
  now?: () => number;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  onNotify?: (record: WatchRecord, message: string) => Promise<void>;
  onWarn?: (message: string) => void;
}

export interface ScheduleWatchInput {
  targetID: string;
  initiatorID: string;
  title?: string;
  baseline?: SessionObservation;
  timeoutMs?: number;
}

export class DelegatedSessionWatcher {
  private records = new Map<string, WatchRecord>();
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly persist: boolean;
  private readonly persistFile?: string;
  private readonly setIntervalFn: typeof setInterval;
  private readonly clearIntervalFn: typeof clearInterval;

  constructor(private readonly opts: WatcherOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.intervalMs =
      typeof opts.intervalMs === "number" && Number.isFinite(opts.intervalMs) && opts.intervalMs > 0
        ? opts.intervalMs
        : WATCH_INTERVAL_DEFAULT_MS;
    this.timeoutMs =
      typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? opts.timeoutMs
        : WATCH_TIMEOUT_DEFAULT_MS;
    this.persist = opts.persist !== false && Boolean(opts.persistFile);
    this.persistFile = opts.persistFile;
    this.setIntervalFn = opts.setIntervalFn ?? setInterval;
    this.clearIntervalFn = opts.clearIntervalFn ?? clearInterval;
  }

  get size(): number {
    return this.records.size;
  }

  get(targetID: string): WatchRecord | undefined {
    return this.records.get(oneLine(targetID));
  }

  list(): WatchRecord[] {
    return [...this.records.values()];
  }

  private save(): void {
    if (!this.persist || !this.persistFile) return;
    try {
      writeWatchersFileAtomic(this.persistFile, this.records, this.now());
    } catch (e) {
      this.opts.onWarn?.(`failed to persist session watchers: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Resume persisted waiting watchers (called on plugin startup). */
  resume(): number {
    if (!this.persist || !this.persistFile) return 0;
    const loaded = readWatchersFile(this.persistFile);
    let changed = false;
    for (const [key, rec] of Object.entries(loaded)) {
      if (!this.records.has(key)) {
        this.records.set(key, rec);
        changed = true;
      }
    }
    if (this.records.size > 0) this.ensureTimer();
    if (changed) this.save();
    return this.records.size;
  }

  /** Schedule/reset a watcher for targetID (one record per target; initiator==target ignored). */
  schedule(input: ScheduleWatchInput): WatchRecord | undefined {
    const targetID = oneLine(input.targetID);
    const initiatorID = oneLine(input.initiatorID);
    if (!targetID || !initiatorID || targetID === initiatorID) return undefined;
    const promptedAt = this.now();
    const record = createWatchRecord({
      targetID,
      initiatorID,
      title: input.title,
      promptedAt,
      timeoutMs: input.timeoutMs ?? this.timeoutMs,
      baseline: input.baseline,
    });
    this.records.set(targetID, record);
    this.save();
    this.ensureTimer();
    return record;
  }

  cancel(targetID: string): boolean {
    const key = oneLine(targetID);
    const removed = this.records.delete(key);
    if (removed) this.save();
    if (this.records.size === 0) this.stopTimer();
    return removed;
  }

  stop(): void {
    this.records.clear();
    this.stopTimer();
  }

  /** Stop timer without clearing records (for plugin cleanup; records stay persisted). */
  dispose(): void {
    this.stopTimer();
  }

  private ensureTimer(): void {
    if (this.timer || this.records.size === 0) return;
    const t = this.setIntervalFn(() => {
      void this.tick();
    }, this.intervalMs);
    (t as any).unref?.();
    this.timer = t;
  }

  private stopTimer(): void {
    if (this.timer) {
      this.clearIntervalFn(this.timer);
      this.timer = undefined;
    }
  }

  private observationFromRaw(raw: unknown): SessionObservation {
    const summary = normalizeApiSession(raw);
    return observationFromSummary(summary ?? undefined);
  }

  private async notify(record: WatchRecord, message: string): Promise<void> {
    if (this.opts.onNotify) {
      await this.opts.onNotify(record, message);
      return;
    }
    const session = this.opts.session;
    if (!session || typeof session.prompt !== "function") {
      throw new Error("ctx.session.prompt is not available for watcher notification");
    }
    await session.prompt({ sessionID: record.initiatorID, text: message });
  }

  /** Poll all active watchers once (public for tests/manual invocation). */
  async tick(nowOverride?: number): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = nowOverride ?? this.now();
      const entries = [...this.records.entries()];
      let changed = false;
      for (const [key, record] of entries) {
        if (this.records.get(key) !== record) continue; // reset/replaced while awaiting
        let obs: SessionObservation = {};
        try {
          const get = this.opts.session?.get;
          if (typeof get === "function") {
            const raw = await get({ sessionID: record.targetID });
            obs = this.observationFromRaw(raw);
          }
        } catch {
          // transient/session unavailable: keep waiting until timeout
          obs = {};
        }
        if (this.records.get(key) !== record) continue;
        const decision = advanceWatchRecord(record, obs, now);
        if (decision.action === "wait") {
          if (JSON.stringify(decision.record) !== JSON.stringify(record)) {
            this.records.set(key, decision.record);
            changed = true;
          }
          continue;
        }
        if (decision.action === "notify_idle" || decision.action === "notify_timeout") {
          this.records.delete(key);
          changed = true;
          try {
            await this.notify(decision.record, decision.message);
          } catch (e) {
            this.opts.onWarn?.(`failed to notify initiator ${decision.record.initiatorID}: ${e instanceof Error ? e.message : String(e)}`);
          }
          continue;
        }
        // drop (self/already_notified)
        this.records.delete(key);
        changed = true;
      }
      if (changed) this.save();
      if (this.records.size === 0) this.stopTimer();
    } finally {
      this.ticking = false;
    }
  }
}

export function resolveWatcherOptions(
  options: SessionsPluginOptions = {},
  defaults: { intervalMs?: number; timeoutMs?: number } = {},
): { intervalMs: number; timeoutMs: number; notifyOnComplete: boolean; watchersFile?: string } {
  const num = (v: unknown, fallback: number): number => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    intervalMs: num(options.watchIntervalMs, defaults.intervalMs ?? WATCH_INTERVAL_DEFAULT_MS),
    timeoutMs: num(options.watchTimeoutMs, defaults.timeoutMs ?? WATCH_TIMEOUT_DEFAULT_MS),
    notifyOnComplete: options.notifyOnComplete !== false,
    watchersFile: typeof options.watchersFile === "string" && options.watchersFile.trim() ? options.watchersFile.trim() : undefined,
  };
}

export function createWatcherForContext(
  ctx: SessionsContextLike | undefined,
  options: SessionsPluginOptions = {},
  home: string = homedir(),
): DelegatedSessionWatcher {
  const projectDir = oneLine(ctx?.location?.directory) || process.cwd();
  const resolved = resolveWatcherOptions(options);
  const persistFile = resolveWatchersPath(projectDir, options, home);
  const session = (ctx as any)?.session as WatchSessionApi | undefined;
  return new DelegatedSessionWatcher({
    session,
    persistFile,
    persist: true,
    intervalMs: resolved.intervalMs,
    timeoutMs: resolved.timeoutMs,
  });
}
