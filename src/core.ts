import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export const DEFAULT_LIST_LIMIT = 20;
export const MAX_LIST_LIMIT = 100;
export const MAX_API_FETCH = 500;

export interface SessionSummary {
  id: string;
  title?: string;
  directory?: string;
  updated?: number;
  created?: number;
  /** Start of the most recent execution (epoch ms). */
  busy?: number;
  /** End of the most recent completed execution (epoch ms). */
  idle?: number;
  outcome?: string;
  archived?: number;
}

export interface SessionQuery {
  dir?: string;
  title?: string;
  limit?: number;
}

export interface SessionsPluginOptions {
  /** Override OpenCode SQLite DB path (default: env / platform data dir). */
  sessionsDb?: string;
  defaultLimit?: number;
  maxLimit?: number;
  apiFetchLimit?: number;
  /** Notebook directory inside the project (default ".tools"). */
  notebookDir?: string;
  /** Registry file for sessions delegated via sessions_prompt (default <notebookDir>/agent-sessions.json). */
  agentSessionsFile?: string;
  /** TTL for delegated-session registry entries in ms (default 7 days; 0 disables TTL). */
  agentSessionsTtlMs?: number | string;
  /** Max entries kept in the delegated-session registry (default 500). */
  agentSessionsMax?: number | string;
  /** Track delegated target sessions and notify the initiating session on completion (default true). */
  notifyOnComplete?: boolean;
  /** Watcher poll interval in ms (default 20000). */
  watchIntervalMs?: number | string;
  /** Watcher timeout in ms (default 2 hours). */
  watchTimeoutMs?: number | string;
  /** Persisted watcher file (default session-watchers.json next to agent-sessions.json). */
  watchersFile?: string;
  /** Directories whose immediate subdirectories are registered projects (default ~/Workplace). */
  projectRoots?: string[] | string;
  /** Alias for projectRoots. */
  roots?: string[] | string;
}

export interface ResolveInput {
  sessionID?: string;
  title?: string;
  pick?: number | string;
}

export interface SessionApiLike {
  list?: (input?: any) => Promise<any>;
  get?: (input?: any) => Promise<any>;
  prompt?: (input?: any) => Promise<any>;
}

export interface SessionsContextLike {
  options?: unknown;
  location?: { directory?: string } | undefined;
  session?: SessionApiLike | undefined;
}

export type SessionHints = Map<string, string>;

export interface ListResult {
  sessions: SessionSummary[];
  total: number;
  limit: number;
  source: "db" | "api" | "none";
  dbPath: string;
  notes: string[];
}

export interface SessionChoice {
  session: SessionSummary;
  candidates: SessionSummary[];
  mode: "id" | "pick" | "single" | "exact";
  titleQuery?: string;
}

export class SessionResolutionError extends Error {
  readonly candidates: SessionSummary[];

  constructor(message: string, candidates: SessionSummary[] = []) {
    super(message);
    this.name = "SessionResolutionError";
    this.candidates = candidates;
  }
}

// ---------------------------------------------------------------- basics

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Collapse whitespace to a single line (for titles, directories, notes in listings). */
export function oneLine(v: unknown): string {
  if (v === undefined || v === null) return "";
  return String(v).replace(/\s+/g, " ").trim();
}

/** Trim but preserve internal line breaks (for stored notes). */
export function cleanText(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/\r\n?/g, "\n").trim();
  return s ? s : undefined;
}

/** Normalize a timestamp (seconds or milliseconds) to epoch milliseconds. */
export function normalizeTs(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return undefined;
  return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
}

export function formatTs(ms: number | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "-";
  try {
    return new Date(ms).toISOString().replace(/\.000Z$/, "Z");
  } catch {
    return "-";
  }
}

/** Default OpenCode data directory / SQLite database path. */
export function defaultOpenCodeDbPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  platform: string = process.platform,
): string {
  if (env.OPENCODE_DATA_DIR) return join(env.OPENCODE_DATA_DIR, "opencode.db");
  if (env.XDG_DATA_HOME) return join(env.XDG_DATA_HOME, "opencode", "opencode.db");
  if (platform === "win32" && env.LOCALAPPDATA) return join(env.LOCALAPPDATA, "opencode", "opencode.db");
  if (platform === "darwin") return join(home, "Library", "Application Support", "opencode", "opencode.db");
  return join(home, ".local", "share", "opencode", "opencode.db");
}

/** Expand ~ and resolve relative paths against baseDir (absolute / drive-letter paths stay as-is). */
export function resolveUserPath(
  p: string,
  baseDir?: string,
  home: string = homedir(),
): string {
  let v = oneLine(p);
  if (!v) return "";
  if (v === "~") v = home;
  else if (v.startsWith("~/") || v.startsWith("~\\")) v = join(home, v.slice(2));
  if (isAbsolute(v) || /^[A-Za-z]:[\\/]/.test(v)) return v;
  return baseDir ? resolve(baseDir, v) : v;
}

export function resolveDbPath(
  options: SessionsPluginOptions = {},
  ctx?: SessionsContextLike,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  platform: string = process.platform,
): string {
  const opt = typeof options.sessionsDb === "string" ? options.sessionsDb.trim() : "";
  if (opt) return resolveUserPath(opt, ctx?.location?.directory, home);
  return defaultOpenCodeDbPath(env, home, platform);
}

// ------------------------------------------------------- session records

export function normalizeApiSession(row: unknown): SessionSummary | undefined {
  if (!row || typeof row !== "object") return undefined;
  const r = row as Record<string, any>;
  const id = typeof r.id === "string" ? r.id.trim() : "";
  if (!id) return undefined;
  const rec: SessionSummary = { id };
  const title = typeof r.title === "string" ? r.title.trim() : "";
  if (title) rec.title = title;
  const locationDir = typeof r.location?.directory === "string" ? r.location.directory.trim() : "";
  const topDir = typeof r.directory === "string" ? r.directory.trim() : "";
  if (locationDir || topDir) rec.directory = locationDir || topDir;
  const time = r.time && typeof r.time === "object" ? (r.time as Record<string, unknown>) : undefined;
  const created = normalizeTs(time?.created ?? r.time_created ?? r.created);
  const updated = normalizeTs(time?.updated ?? r.time_updated ?? r.updated);
  const busy = normalizeTs(time?.busy ?? r.time_busy);
  const idle = normalizeTs(time?.idle ?? r.time_idle);
  const archived = normalizeTs(time?.archived ?? r.time_archived ?? r.archived);
  if (created !== undefined) rec.created = created;
  if (updated !== undefined) rec.updated = updated;
  if (busy !== undefined) rec.busy = busy;
  if (idle !== undefined) rec.idle = idle;
  if (archived !== undefined) rec.archived = archived;
  const outcomeRaw = r.outcome ?? r.idle_outcome;
  const outcome = typeof outcomeRaw === "string" ? outcomeRaw.trim() : "";
  if (outcome) rec.outcome = outcome;
  return rec;
}

/** Normalize API list rows: drop child/archived sessions and dedupe by id. */
export function normalizeApiSessions(rows: unknown): SessionSummary[] {
  if (!Array.isArray(rows)) return [];
  const out: SessionSummary[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row && typeof row === "object" && (row as Record<string, unknown>).parentID) continue;
    const rec = normalizeApiSession(row);
    if (!rec || seen.has(rec.id) || rec.archived !== undefined) continue;
    seen.add(rec.id);
    out.push(rec);
  }
  return out;
}

export function sessionsFromApiResponse(res: unknown): SessionSummary[] {
  const r = res as Record<string, unknown> | undefined;
  const rows = Array.isArray(r?.data) ? r?.data : Array.isArray(res) ? res : [];
  return normalizeApiSessions(rows);
}

export function sessionFromDbRow(row: unknown): SessionSummary | undefined {
  if (!row || typeof row !== "object") return undefined;
  const r = row as Record<string, any>;
  const id = typeof r.id === "string" ? r.id.trim() : "";
  if (!id) return undefined;
  const rec: SessionSummary = { id };
  const title = typeof r.title === "string" ? r.title.trim() : "";
  if (title) rec.title = title;
  const directory = typeof r.directory === "string" ? r.directory.trim() : "";
  if (directory) rec.directory = directory;
  const created = normalizeTs(r.time_created);
  const updated = normalizeTs(r.time_updated);
  const busy = normalizeTs(r.time_busy);
  const idle = normalizeTs(r.time_idle);
  const archived = normalizeTs(r.time_archived);
  if (created !== undefined) rec.created = created;
  if (updated !== undefined) rec.updated = updated;
  if (busy !== undefined) rec.busy = busy;
  if (idle !== undefined) rec.idle = idle;
  if (archived !== undefined) rec.archived = archived;
  const outcome = typeof r.idle_outcome === "string" ? r.idle_outcome.trim() : "";
  if (outcome) rec.outcome = outcome;
  return rec;
}

export function normalizePathForMatch(p: unknown): string {
  let s = oneLine(p);
  if (!s) return "";
  s = s.replace(/\\/g, "/").replace(/\/+$/, "");
  return (s || "/").toLowerCase();
}

export function expandDirQuery(dir: unknown, home: string = homedir()): string {
  const raw = oneLine(dir);
  if (!raw) return "";
  if (raw === "~") return home;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(home, raw.slice(2));
  return raw;
}

/** Filter sessions: dir = case-insensitive substring (prefix included), title = case-insensitive substring. */
export function filterSessions(
  sessions: SessionSummary[],
  query: SessionQuery = {},
  home: string = homedir(),
): SessionSummary[] {
  const dirQ = normalizePathForMatch(expandDirQuery(query.dir, home));
  const titleQ = oneLine(query.title).toLowerCase();
  if (!dirQ && !titleQ) return [...sessions];
  return sessions.filter((s) => {
    if (dirQ) {
      const d = normalizePathForMatch(s.directory);
      if (!d || !d.includes(dirQ)) return false;
    }
    if (titleQ) {
      const t = oneLine(s.title).toLowerCase();
      if (!t || !t.includes(titleQ)) return false;
    }
    return true;
  });
}

/** Sort newest-updated first; missing updated last; id ascending breaks ties. */
export function sortSessions(sessions: SessionSummary[]): SessionSummary[] {
  return [...sessions].sort((a, b) => {
    const diff = (b.updated ?? 0) - (a.updated ?? 0);
    if (diff !== 0) return diff;
    return a.id.localeCompare(b.id);
  });
}

export function normalizeLimit(
  value: unknown,
  fallback: number = DEFAULT_LIST_LIMIT,
  max: number = MAX_LIST_LIMIT,
): number {
  const cap = Number.isFinite(max) && max >= 1 ? Math.floor(max) : MAX_LIST_LIMIT;
  const fb = Number.isFinite(fallback) && fallback >= 1 ? Math.floor(fallback) : DEFAULT_LIST_LIMIT;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return Math.min(Math.max(fb, 1), cap);
  return Math.min(Math.max(Math.floor(n), 1), cap);
}

// ------------------------------------------------------------ DB source

export interface DbReadResult {
  sessions: SessionSummary[];
  error?: string;
}

/** Read all top-level sessions from the OpenCode SQLite DB (`session_v2`). */
export async function readSessionsFromDbFile(dbPath: string): Promise<DbReadResult> {
  if (!dbPath || !existsSync(dbPath)) return { sessions: [], error: `database not found: ${dbPath || "(empty path)"}` };

  let DatabaseSync: any;
  try {
    const mod: any = await import("node:sqlite");
    DatabaseSync = mod.DatabaseSync ?? mod.default?.DatabaseSync;
  } catch (e) {
    return { sessions: [], error: `node:sqlite is unavailable (${errorMessage(e)})` };
  }
  if (typeof DatabaseSync !== "function") return { sessions: [], error: "node:sqlite is unavailable" };

  let db: any;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    try {
      db = new DatabaseSync(dbPath);
    } catch (e) {
      return { sessions: [], error: `cannot open database ${dbPath}: ${errorMessage(e)}` };
    }
  }

  try {
    const fullSql =
      "SELECT id, title, directory, time_created, time_updated, time_busy, time_idle, idle_outcome, time_archived " +
      "FROM session_v2 WHERE parent_id IS NULL AND time_archived IS NULL ORDER BY time_updated DESC";
    const minSql =
      "SELECT id, title, directory, time_created, time_updated FROM session_v2 WHERE parent_id IS NULL ORDER BY time_updated DESC";
    let rows: any[] = [];
    try {
      rows = db.prepare(fullSql).all() ?? [];
    } catch {
      try {
        rows = db.prepare(minSql).all() ?? [];
      } catch (e) {
        return { sessions: [], error: `cannot read session_v2 from ${dbPath}: ${errorMessage(e)}` };
      }
    }
    const sessions: SessionSummary[] = [];
    for (const row of rows) {
      const rec = sessionFromDbRow(row);
      if (rec && rec.archived === undefined) sessions.push(rec);
    }
    return { sessions };
  } catch (e) {
    return { sessions: [], error: `cannot read session_v2 from ${dbPath}: ${errorMessage(e)}` };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/** Convenience filtered read from DB. */
export async function readSessionsFromDb(
  dbPath: string,
  query: SessionQuery = {},
  home: string = homedir(),
): Promise<SessionSummary[]> {
  const res = await readSessionsFromDbFile(dbPath);
  const limit = normalizeLimit(query.limit, MAX_LIST_LIMIT, MAX_LIST_LIMIT);
  return sortSessions(filterSessions(res.sessions, query, home)).slice(0, limit);
}

// ----------------------------------------------------------- API source

export async function fetchSessionsViaApi(
  sessionApi: SessionApiLike | undefined,
  maxRows: number = MAX_API_FETCH,
): Promise<SessionSummary[]> {
  if (!sessionApi || typeof sessionApi.list !== "function") return [];
  const cap = Math.max(1, Math.floor(maxRows));
  const out: SessionSummary[] = [];
  const seenIds = new Set<string>();
  const usedCursors = new Set<string>();
  let cursor: string | undefined;

  for (let page = 0; page < 20 && out.length < cap; page++) {
    const input: Record<string, unknown> = { limit: Math.min(100, cap - out.length), order: "desc" };
    if (cursor) input.cursor = cursor;
    const res = await sessionApi.list(input);
    const r = res as Record<string, any> | undefined;
    const rows = Array.isArray(r?.data) ? r?.data : Array.isArray(res) ? res : [];
    for (const s of sessionsFromApiResponse(res)) {
      if (seenIds.has(s.id)) continue;
      seenIds.add(s.id);
      out.push(s);
    }
    const next = r?.cursor?.next;
    if (rows.length === 0 || typeof next !== "string" || !next || usedCursors.has(next) || out.length >= cap) break;
    usedCursors.add(next);
    cursor = next;
  }
  return out.slice(0, cap);
}

/** List sessions: OpenCode DB first, then session.list API fallback; filtered and sorted locally. */
export async function listSessions(
  ctx: SessionsContextLike | undefined,
  options: SessionsPluginOptions = {},
  query: SessionQuery = {},
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<ListResult> {
  const maxLimit = normalizeLimit(options.maxLimit, MAX_LIST_LIMIT, MAX_LIST_LIMIT);
  const limit = normalizeLimit(query.limit, options.defaultLimit ?? DEFAULT_LIST_LIMIT, maxLimit);
  const dbPath = resolveDbPath(options, ctx, env, home);
  const notes: string[] = [];

  let dbSessions: SessionSummary[] = [];
  if (dbPath) {
    const res = await readSessionsFromDbFile(dbPath);
    if (res.error) notes.push(`db: ${res.error}`);
    dbSessions = res.sessions;
  }

  const hasApiList = typeof ctx?.session?.list === "function";

  if (dbSessions.length > 0) {
    const matched = sortSessions(filterSessions(dbSessions, query, home));
    if (matched.length > 0 || !hasApiList) {
      return { sessions: matched.slice(0, limit), total: matched.length, limit, source: "db", dbPath, notes };
    }
    notes.push("db: no sessions matched; falling back to session.list");
  }

  if (hasApiList) {
    try {
      const fetchCap = normalizeLimit(options.apiFetchLimit, MAX_API_FETCH, MAX_API_FETCH);
      const apiSessions = await fetchSessionsViaApi(ctx?.session, fetchCap);
      const matched = sortSessions(filterSessions(apiSessions, query, home));
      return { sessions: matched.slice(0, limit), total: matched.length, limit, source: "api", dbPath, notes };
    } catch (e) {
      notes.push(`session.list failed: ${errorMessage(e)}`);
    }
  }

  return { sessions: [], total: 0, limit, source: "none", dbPath, notes };
}

// ------------------------------------------------------ resolution/format

export function sessionLine(s: SessionSummary, index?: number, hint?: string): string {
  const prefix = index !== undefined ? `${index}. ` : "";
  const base =
    `${prefix}${s.id}  ${formatTs(s.updated)}  ${oneLine(s.directory) || "-"}  ${oneLine(s.title) || "(untitled)"}`;
  return hint ? `${base}  [${oneLine(hint)}]` : base;
}

export function formatCandidateLines(candidates: SessionSummary[], hints?: SessionHints): string {
  return candidates.map((s, i) => sessionLine(s, i + 1, hints?.get(s.id))).join("\n");
}

/** Resolve sessionID | title (+ optional 1-based pick among title matches, newest first). */
export function resolveSessionChoice(
  sessions: SessionSummary[],
  input: ResolveInput,
  home: string = homedir(),
  hints?: SessionHints,
): SessionChoice {
  const explicitId = oneLine(input.sessionID);
  if (explicitId) {
    const found = sessions.find((s) => s.id === explicitId);
    return { session: found ?? { id: explicitId }, candidates: [], mode: "id" };
  }

  const titleQuery = oneLine(input.title);
  if (!titleQuery) throw new SessionResolutionError("sessions_prompt requires sessionID or title (non-empty)");

  const candidates = sortSessions(filterSessions(sessions, { title: titleQuery }, home));

  if (input.pick !== undefined && input.pick !== null && String(input.pick).trim() !== "") {
    const pickNum = typeof input.pick === "number" ? input.pick : Number(String(input.pick).trim());
    if (!Number.isInteger(pickNum) || pickNum < 1) {
      throw new SessionResolutionError(
        `pick must be a positive 1-based integer (got ${JSON.stringify(input.pick)})`,
        candidates,
      );
    }
    if (candidates.length === 0) {
      throw new SessionResolutionError(`no session found with title matching "${titleQuery}"`, []);
    }
    if (pickNum > candidates.length) {
      throw new SessionResolutionError(
        `pick ${pickNum} is out of range: ${candidates.length} session(s) match title "${titleQuery}"\n` +
          formatCandidateLines(candidates, hints),
        candidates,
      );
    }
    return { session: candidates[pickNum - 1], candidates, mode: "pick", titleQuery };
  }

  if (candidates.length === 0) {
    throw new SessionResolutionError(
      `no session found with title matching "${titleQuery}". Use sessions_list to see available sessions.`,
      [],
    );
  }
  if (candidates.length === 1) return { session: candidates[0], candidates, mode: "single", titleQuery };

  const exact = candidates.filter((s) => oneLine(s.title).toLowerCase() === titleQuery.toLowerCase());
  if (exact.length === 1) return { session: exact[0], candidates, mode: "exact", titleQuery };

  throw new SessionResolutionError(
    `multiple sessions match title "${titleQuery}":\n${formatCandidateLines(candidates, hints)}\n` +
      "Re-call with pick: <1-based index> or sessionID: <id>.",
    candidates,
  );
}

export function formatListResult(result: ListResult, query: SessionQuery = {}, hints?: SessionHints): string {
  const filterParts: string[] = [];
  if (oneLine(query.dir)) filterParts.push(`dir contains "${oneLine(query.dir)}"`);
  if (oneLine(query.title)) filterParts.push(`title contains "${oneLine(query.title)}"`);
  const filter = filterParts.length ? `; filter: ${filterParts.join(", ")}` : "";
  const lines: string[] = [];
  lines.push(
    `${result.total} session(s) matched, showing ${result.sessions.length} (limit ${result.limit}; source: ${result.source}` +
      `${result.dbPath ? `; db: ${result.dbPath}` : ""}${filter})`,
  );
  if (result.sessions.length === 0) {
    lines.push("no sessions found");
  } else {
    result.sessions.forEach((s, i) => lines.push(sessionLine(s, i + 1, hints?.get(s.id))));
  }
  for (const note of result.notes) lines.push(`note: ${note}`);
  return lines.join("\n");
}

export function formatPromptResult(result: PromptResult): string {
  const lines = [
    `prompted: ${result.session.id}`,
    `title: ${oneLine(result.session.title) || "(untitled)"}`,
  ];
  if (result.session.directory) lines.push(`directory: ${oneLine(result.session.directory)}`);
  lines.push(`resolved: ${result.mode}`);
  lines.push(`delivery: ${result.delivery}`);
  if (result.inbox) {
    const parts = [result.inbox.id, result.inbox.type, result.inbox.delivery].filter(
      (v): v is string => typeof v === "string" && v.length > 0,
    );
    if (parts.length) lines.push(`inbox: ${parts.join(" ")}`);
  }
  if (result.delegatedRegistry) lines.push(`delegated-registry: ${result.delegatedRegistry}`);
  if (result.delegatedWarning) lines.push(`warning: ${result.delegatedWarning}`);
  return lines.join("\n");
}

// ------------------------------------------------------- prompt/status

export interface SessionInfoResult {
  summary: SessionSummary;
  raw: Record<string, unknown>;
}

export async function fetchSessionInfo(
  sessionApi: SessionApiLike | undefined,
  sessionID: string,
): Promise<SessionInfoResult> {
  const id = oneLine(sessionID);
  if (!id) throw new Error("sessionID is required");
  if (!sessionApi || typeof sessionApi.get !== "function") {
    throw new Error(`ctx.session.get is not available; cannot validate session ${id}`);
  }
  let raw: unknown;
  try {
    raw = await sessionApi.get({ sessionID: id });
  } catch (e) {
    throw new Error(`session not found: ${id} (${errorMessage(e)})`);
  }
  const summary = normalizeApiSession(raw);
  if (!summary) throw new Error(`session not found: ${id} (session.get returned no session)`);
  if (summary.id !== id) throw new Error(`session.get returned unexpected id ${summary.id} for ${id}`);
  return { summary, raw: raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {} };
}

export function buildPromptPayload(
  sessionID: string,
  text: string,
  steer: boolean = true,
): { sessionID: string; text: string; delivery?: "steer" } {
  return steer ? { sessionID, text, delivery: "steer" } : { sessionID, text };
}

export interface PromptResult {
  session: SessionSummary;
  mode: SessionChoice["mode"];
  candidates: SessionSummary[];
  delivery: "steer" | "default";
  inbox?: { id?: string; type?: string; delivery?: string };
  /** Registry file updated to mark the target session as delegated by the agent. */
  delegatedRegistry?: string;
  /** Non-fatal warning when the registry could not be written (the prompt was still sent). */
  delegatedWarning?: string;
}

export interface PromptInput extends ResolveInput {
  text?: unknown;
  steer?: unknown;
  /** Set false to disable completion watcher/notification for this call. */
  notify?: unknown;
}

export async function promptSession(
  ctx: SessionsContextLike | undefined,
  options: SessionsPluginOptions = {},
  input: PromptInput,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<PromptResult> {
  const text = typeof input.text === "string" ? input.text : "";
  if (!text.trim()) throw new Error("text is required and must not be empty");
  const steer = input.steer !== false;
  const sessionApi = ctx?.session;
  if (!sessionApi || typeof sessionApi.prompt !== "function") {
    throw new Error("ctx.session.prompt is not available");
  }

  const hints = loadNotebookHints(ctx, options, home);
  let choice: SessionChoice;
  const explicitId = oneLine(input.sessionID);
  if (explicitId) {
    choice = resolveSessionChoice([], { sessionID: explicitId });
  } else {
    if (!oneLine(input.title)) throw new Error("sessions_prompt requires sessionID or title (non-empty)");
    const maxLimit = normalizeLimit(options.maxLimit, MAX_LIST_LIMIT, MAX_LIST_LIMIT);
    const listed = await listSessions(ctx, options, { title: input.title, limit: maxLimit }, env, home);
    try {
      choice = resolveSessionChoice(listed.sessions, input, home, hints);
    } catch (e) {
      if (e instanceof SessionResolutionError && listed.sessions.length === 0 && listed.notes.length > 0) {
        throw new SessionResolutionError(`${e.message}\nsource notes: ${listed.notes.join("; ")}`, e.candidates);
      }
      throw e;
    }
  }

  const { summary } = await fetchSessionInfo(sessionApi, choice.session.id);
  const payload = buildPromptPayload(summary.id, text, steer);

  // Mark the target as delegated BEFORE prompting (a permission request may arrive immediately),
  // and roll the registry file back atomically if ctx.session.prompt fails.
  const projectDir = oneLine(ctx?.location?.directory) || process.cwd();
  const registryFile = resolveAgentSessionsPath(projectDir, options, home);
  const registrySnapshot = snapshotAgentSessionsFile(registryFile);
  let delegatedRegistry: string | undefined;
  let delegatedWarning: string | undefined;
  try {
    delegatedRegistry = markAgentSession(ctx, options, summary, home);
  } catch (e) {
    delegatedWarning = `failed to record delegated session: ${errorMessage(e)}`;
  }
  let res: unknown;
  try {
    res = await sessionApi.prompt(payload);
  } catch (e) {
    if (delegatedRegistry) {
      try {
        restoreAgentSessionsSnapshot(registryFile, registrySnapshot);
      } catch {
        // best-effort rollback; keep the original prompt error
      }
    }
    throw e;
  }

  const inbox: NonNullable<PromptResult["inbox"]> = {};
  if (res && typeof res === "object") {
    const r = res as Record<string, unknown>;
    if (typeof r.id === "string") inbox.id = r.id;
    if (typeof r.type === "string") inbox.type = r.type;
    if (typeof r.delivery === "string") inbox.delivery = r.delivery;
  }

  return {
    session: summary,
    mode: choice.mode,
    candidates: choice.candidates,
    delivery: steer ? "steer" : "default",
    ...(Object.keys(inbox).length ? { inbox } : {}),
    ...(delegatedRegistry ? { delegatedRegistry } : {}),
    ...(delegatedWarning ? { delegatedWarning } : {}),
  };
}

export interface SessionStatusResult extends SessionInfoResult {}

export async function getSessionStatus(
  ctx: SessionsContextLike | undefined,
  input: { sessionID?: unknown },
): Promise<SessionStatusResult> {
  const id = oneLine(input?.sessionID);
  if (!id) throw new Error("sessionID is required");
  if (!ctx?.session || typeof ctx.session.get !== "function") {
    throw new Error("ctx.session.get is not available");
  }
  return fetchSessionInfo(ctx.session, id);
}

/** Derive busy/idle/archived state from session timestamps (busy > idle means a run is active). */
export function deriveActivity(s: {
  busy?: number;
  idle?: number;
  updated?: number;
  outcome?: string;
  archived?: number;
}): { state: "busy" | "idle" | "archived" | "unknown"; label: string } {
  if (s.archived !== undefined) return { state: "archived", label: `archived ${formatTs(s.archived)}` };
  if (s.busy !== undefined && (s.idle === undefined || s.busy > s.idle)) {
    return { state: "busy", label: `busy since ${formatTs(s.busy)}` };
  }
  if (s.idle !== undefined) {
    return {
      state: "idle",
      label: `idle since ${formatTs(s.idle)}${s.outcome ? ` (${s.outcome})` : ""}`,
    };
  }
  if (s.updated !== undefined) return { state: "unknown", label: `updated ${formatTs(s.updated)} (activity unknown)` };
  return { state: "unknown", label: "activity unknown" };
}

export function formatStatusResult(result: SessionStatusResult, hint?: string): string {
  const s = result.summary;
  const raw = result.raw;
  const lines = [
    `id: ${s.id}`,
    `title: ${oneLine(s.title) || "(untitled)"}`,
    `directory: ${oneLine(s.directory) || "-"}`,
    `created: ${formatTs(s.created)}`,
    `updated: ${formatTs(s.updated)}`,
    `status: ${deriveActivity(s).label}`,
  ];
  if (typeof raw.parentID === "string" && raw.parentID) lines.push(`parent: ${raw.parentID}`);
  if (typeof raw.agent === "string" && raw.agent) lines.push(`agent: ${raw.agent}`);
  const model = raw.model && typeof raw.model === "object" ? (raw.model as Record<string, unknown>) : undefined;
  if (model) {
    const ref = [model.providerID, model.id]
      .filter((v): v is string => typeof v === "string" && v.length > 0)
      .join("/");
    if (ref) lines.push(`model: ${ref}`);
  }
  if (s.outcome) lines.push(`outcome: ${s.outcome}`);
  if (typeof raw.cost === "number" && Number.isFinite(raw.cost)) lines.push(`cost: $${raw.cost}`);
  if (hint) lines.push(`notebook: ${hint}`);
  return lines.join("\n");
}

// --------------------------------------------------------------- notebook

export interface NotebookProject {
  path: string;
  name: string;
  description?: string;
}

export interface NotebookSessionNote {
  id: string;
  title?: string;
  directory?: string;
  updated?: number;
  busy?: number;
  idle?: number;
  outcome?: string;
  archived?: number;
  role?: string;
  note?: string;
  noteUpdatedAt?: number;
}

export interface NotebookData {
  version: 1;
  updatedAt: number;
  roots: string[];
  projects: NotebookProject[];
  sessions: NotebookSessionNote[];
}

export interface NotebookPaths {
  dir: string;
  jsonPath: string;
  mdPath: string;
}

export interface ProjectEntry {
  path: string;
  name: string;
}

export function emptyNotebook(): NotebookData {
  return { version: 1, updatedAt: 0, roots: [], projects: [], sessions: [] };
}

function baseNameAny(p: string): string {
  const s = oneLine(p).replace(/[\\/]+$/, "");
  if (!s) return "";
  const parts = s.split(/[\\/]/);
  return parts[parts.length - 1] || s;
}

export function resolveNotebookPaths(
  projectDir: string,
  options: SessionsPluginOptions = {},
  home: string = homedir(),
): NotebookPaths {
  const base = oneLine(projectDir) || process.cwd();
  const dirOpt =
    typeof options.notebookDir === "string" && options.notebookDir.trim() ? options.notebookDir.trim() : ".tools";
  const dir = resolveUserPath(dirOpt, base, home) || join(base, ".tools");
  return {
    dir,
    jsonPath: join(dir, "sessions-notebook.json"),
    mdPath: join(dir, "sessions-notebook.md"),
  };
}

// ------------------------------------------- delegated agent sessions registry

export const AGENT_SESSIONS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const AGENT_SESSIONS_MAX = 500;

export interface AgentSessionEntry {
  updatedAt: number;
  title?: string;
  directory?: string;
  count?: number;
}

export interface AgentSessionsRegistry {
  version: 1;
  updatedAt: number;
  sessions: Record<string, AgentSessionEntry>;
}

export function emptyAgentSessions(): AgentSessionsRegistry {
  return { version: 1, updatedAt: 0, sessions: {} };
}

/** Resolve the delegated-session registry path: option agentSessionsFile or <notebookDir>/agent-sessions.json. */
export function resolveAgentSessionsPath(
  projectDir: string,
  options: SessionsPluginOptions = {},
  home: string = homedir(),
): string {
  const base = oneLine(projectDir) || process.cwd();
  const explicit = typeof options.agentSessionsFile === "string" ? options.agentSessionsFile.trim() : "";
  if (explicit) return resolveUserPath(explicit, base, home) || join(base, "agent-sessions.json");
  return join(resolveNotebookPaths(base, options, home).dir, "agent-sessions.json");
}

export function resolveAgentSessionsTtlMs(options: SessionsPluginOptions = {}): number {
  const raw = options.agentSessionsTtlMs;
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) return AGENT_SESSIONS_TTL_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : AGENT_SESSIONS_TTL_MS;
}

export function resolveAgentSessionsMax(options: SessionsPluginOptions = {}): number {
  const raw = options.agentSessionsMax;
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) return AGENT_SESSIONS_MAX;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : AGENT_SESSIONS_MAX;
}

function normalizeAgentSessionEntry(raw: unknown): AgentSessionEntry | undefined {
  if (typeof raw === "number") {
    const t = normalizeTs(raw);
    return t !== undefined ? { updatedAt: t } : undefined;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const updatedAt = normalizeTs(r.updatedAt);
  if (updatedAt === undefined) return undefined;
  const entry: AgentSessionEntry = { updatedAt };
  const title = oneLine(r.title);
  if (title) entry.title = title;
  const directory = oneLine(r.directory);
  if (directory) entry.directory = directory;
  const count = Number(r.count);
  if (Number.isFinite(count) && count >= 1) entry.count = Math.floor(count);
  return entry;
}

export function normalizeAgentSessionsRegistry(raw: unknown): AgentSessionsRegistry {
  const out = emptyAgentSessions();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const r = raw as Record<string, unknown>;
  const topUpdatedAt = normalizeTs(r.updatedAt);
  if (topUpdatedAt !== undefined) out.updatedAt = topUpdatedAt;
  const src = r.sessions;
  if (!src || typeof src !== "object" || Array.isArray(src)) return out;
  for (const [key, value] of Object.entries(src as Record<string, unknown>)) {
    const id = oneLine(key);
    if (!id) continue;
    const entry = normalizeAgentSessionEntry(value);
    if (entry) out.sessions[id] = entry;
  }
  return out;
}

/** Drop expired entries (updatedAt older than ttlMs; ttl 0 = no TTL) and keep at most max newest entries. */
export function pruneAgentSessionsRegistry(
  raw: unknown,
  now: number = Date.now(),
  ttlMs: number = AGENT_SESSIONS_TTL_MS,
  max: number = AGENT_SESSIONS_MAX,
): AgentSessionsRegistry {
  const data = normalizeAgentSessionsRegistry(raw);
  const ttl = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : AGENT_SESSIONS_TTL_MS;
  const cap = Number.isFinite(max) && max >= 1 ? Math.floor(max) : AGENT_SESSIONS_MAX;
  const entries = Object.entries(data.sessions).filter(([, entry]) => ttl === 0 || now - entry.updatedAt <= ttl);
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt || a[0].localeCompare(b[0]));
  const sessions: Record<string, AgentSessionEntry> = {};
  for (const [id, entry] of entries.slice(0, cap)) sessions[id] = entry;
  return { version: 1, updatedAt: data.updatedAt, sessions };
}

export function mergeAgentSessionRegistry(
  previous: unknown,
  session: { id: string; title?: string; directory?: string },
  now: number = Date.now(),
  ttlMs: number = AGENT_SESSIONS_TTL_MS,
  max: number = AGENT_SESSIONS_MAX,
): AgentSessionsRegistry {
  const id = oneLine(session.id);
  if (!id) throw new Error("session id is required to mark a delegated session");
  const prev = pruneAgentSessionsRegistry(previous, now, ttlMs, max);
  const old = prev.sessions[id];
  const entry: AgentSessionEntry = {
    updatedAt: now,
    ...(oneLine(session.title) ? { title: oneLine(session.title) } : {}),
    ...(oneLine(session.directory) ? { directory: oneLine(session.directory) } : {}),
    ...(old?.count ? { count: old.count + 1 } : { count: 1 }),
  };
  prev.sessions[id] = entry;
  const pruned = pruneAgentSessionsRegistry(prev, now, ttlMs, max);
  pruned.updatedAt = now;
  return pruned;
}

/** Read registry tolerantly for writing (missing/corrupt file => empty registry). */
export function readAgentSessionsFile(filePath: string): AgentSessionsRegistry {
  if (!existsSync(filePath)) return emptyAgentSessions();
  try {
    return normalizeAgentSessionsRegistry(JSON.parse(readFileSync(filePath, "utf8")));
  } catch {
    return emptyAgentSessions();
  }
}

/** Write registry atomically via temp file + rename in the same directory. */
export function writeAgentSessionsFileAtomic(filePath: string, data: AgentSessionsRegistry): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = join(
    dir,
    `.agent-sessions.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  try {
    writeFileSync(tmp, JSON.stringify(normalizeAgentSessionsRegistry(data), null, 2) + "\n", "utf8");
    renameSync(tmp, filePath);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw e;
  }
}

export interface AgentSessionsSnapshot {
  existed: boolean;
  registry: AgentSessionsRegistry;
}

/** Snapshot the registry before a delegated prompt so it can be rolled back on prompt failure. */
export function snapshotAgentSessionsFile(filePath: string): AgentSessionsSnapshot {
  return { existed: existsSync(filePath), registry: readAgentSessionsFile(filePath) };
}

/** Atomically restore a snapshot (delete the file if it did not exist before). */
export function restoreAgentSessionsSnapshot(filePath: string, snapshot: AgentSessionsSnapshot): void {
  if (!snapshot.existed) {
    try {
      if (existsSync(filePath)) unlinkSync(filePath);
    } catch {
      // ignore
    }
    return;
  }
  writeAgentSessionsFileAtomic(filePath, snapshot.registry);
}

/** Mark sessionID as delegated by the agent (called before sessions_prompt; rolled back on failure). */
export function markAgentSession(
  ctx: SessionsContextLike | undefined,
  options: SessionsPluginOptions = {},
  session: { id: string; title?: string; directory?: string },
  home: string = homedir(),
  now: number = Date.now(),
): string {
  const projectDir = oneLine(ctx?.location?.directory) || process.cwd();
  const filePath = resolveAgentSessionsPath(projectDir, options, home);
  const ttl = resolveAgentSessionsTtlMs(options);
  const max = resolveAgentSessionsMax(options);
  const prev = readAgentSessionsFile(filePath);
  const next = mergeAgentSessionRegistry(prev, session, now, ttl, max);
  writeAgentSessionsFileAtomic(filePath, next);
  return filePath;
}

export function parseRootsList(raw: string, platform: string = process.platform): string[] {
  const sep = platform === "win32" ? /[;,]/ : /[:,]/;
  return raw
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);
}

function rootsFromOption(value: unknown, platform: string): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((v): v is string => typeof v === "string")
      .map((v) => v.trim())
      .filter(Boolean);
  }
  if (typeof value === "string") return parseRootsList(value, platform);
  return [];
}

/** Resolve project roots: options.projectRoots / options.roots -> OPENCODE_SESSIONS_ROOTS -> ~/Workplace. */
export function resolveProjectRoots(
  options: SessionsPluginOptions = {},
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  projectDir: string = process.cwd(),
  platform: string = process.platform,
): string[] {
  let raw = rootsFromOption(options.projectRoots, platform);
  if (!raw.length) raw = rootsFromOption(options.roots, platform);
  if (!raw.length && typeof env.OPENCODE_SESSIONS_ROOTS === "string" && env.OPENCODE_SESSIONS_ROOTS.trim()) {
    raw = parseRootsList(env.OPENCODE_SESSIONS_ROOTS, platform);
  }
  if (!raw.length) raw = [join(home, "Workplace")];

  const out: string[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    const expanded = resolveUserPath(r, projectDir, home);
    if (!expanded) continue;
    const key = normalizePathForMatch(expanded);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(expanded);
  }
  return out;
}

/** Scan roots for project directories: non-hidden immediate subdirectories, plus the root itself if it has .git/.opencode. */
export function scanProjects(roots: string[]): ProjectEntry[] {
  const byKey = new Map<string, ProjectEntry>();
  const add = (p: string) => {
    const clean = resolve(p);
    const key = normalizePathForMatch(clean);
    if (!key || byKey.has(key)) return;
    byKey.set(key, { path: clean, name: baseNameAny(clean) || clean });
  };

  for (const rootRaw of roots ?? []) {
    const root = oneLine(rootRaw);
    if (!root) continue;
    let st;
    try {
      st = statSync(root);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    let entries: Dirent[];
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    if (entries.some((e) => e.name === ".git" || e.name === ".opencode")) {
      // The root itself is a project; its children are not separate projects.
      add(root);
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      add(join(root, e.name));
    }
  }

  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

/** Notebook timestamps are stored as epoch milliseconds already (no seconds heuristic). */
function keepTs(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return undefined;
  return Math.round(v);
}

export function normalizeNotebook(raw: unknown): NotebookData {
  const out = emptyNotebook();
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Record<string, unknown>;
  out.updatedAt = keepTs(r.updatedAt) ?? 0;

  if (Array.isArray(r.roots)) {
    const seen = new Set<string>();
    for (const item of r.roots) {
      const root = oneLine(item);
      const key = normalizePathForMatch(root);
      if (!root || !key || seen.has(key)) continue;
      seen.add(key);
      out.roots.push(root);
    }
  }

  const seenProjects = new Set<string>();
  for (const item of Array.isArray(r.projects) ? r.projects : []) {
    if (!item || typeof item !== "object") continue;
    const p = item as Record<string, unknown>;
    const path = oneLine(p.path);
    const key = normalizePathForMatch(path);
    if (!path || !key || seenProjects.has(key)) continue;
    seenProjects.add(key);
    const rec: NotebookProject = { path, name: oneLine(p.name) || baseNameAny(path) || path };
    const description = cleanText(p.description);
    if (description) rec.description = description;
    out.projects.push(rec);
  }

  const seenSessions = new Set<string>();
  for (const item of Array.isArray(r.sessions) ? r.sessions : []) {
    if (!item || typeof item !== "object") continue;
    const s = item as Record<string, unknown>;
    const id = oneLine(s.id);
    if (!id || seenSessions.has(id)) continue;
    seenSessions.add(id);
    const rec: NotebookSessionNote = { id };
    const title = oneLine(s.title);
    if (title) rec.title = title;
    const directory = oneLine(s.directory);
    if (directory) rec.directory = directory;
    const updated = keepTs(s.updated);
    const busy = keepTs(s.busy);
    const idle = keepTs(s.idle);
    const archived = keepTs(s.archived);
    if (updated !== undefined) rec.updated = updated;
    if (busy !== undefined) rec.busy = busy;
    if (idle !== undefined) rec.idle = idle;
    if (archived !== undefined) rec.archived = archived;
    const outcome = cleanText(s.outcome);
    if (outcome) rec.outcome = outcome;
    const role = cleanText(s.role);
    if (role) rec.role = role;
    const note = cleanText(s.note);
    if (note) rec.note = note;
    const noteUpdatedAt = keepTs(s.noteUpdatedAt);
    if (noteUpdatedAt !== undefined) rec.noteUpdatedAt = noteUpdatedAt;
    out.sessions.push(rec);
  }

  out.projects.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
  out.sessions.sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0) || a.id.localeCompare(b.id));
  return out;
}

export function readNotebookFile(jsonPath: string): NotebookData {
  if (!existsSync(jsonPath)) return emptyNotebook();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(jsonPath, "utf8"));
  } catch (e) {
    throw new Error(`cannot parse notebook ${jsonPath}: ${errorMessage(e)}`);
  }
  return normalizeNotebook(parsed);
}

export interface NotebookMergeInput {
  roots?: string[];
  projects?: ProjectEntry[];
  sessions?: SessionSummary[];
  now?: number;
}

function notebookSessionAsSummary(s: NotebookSessionNote | undefined): SessionSummary | undefined {
  if (!s) return undefined;
  const out: SessionSummary = { id: s.id };
  if (s.title) out.title = s.title;
  if (s.directory) out.directory = s.directory;
  if (s.updated !== undefined) out.updated = s.updated;
  if (s.busy !== undefined) out.busy = s.busy;
  if (s.idle !== undefined) out.idle = s.idle;
  if (s.outcome) out.outcome = s.outcome;
  if (s.archived !== undefined) out.archived = s.archived;
  return out;
}

/** Merge scanned projects and live sessions into the notebook, preserving manual descriptions/roles/notes. */
export function mergeNotebook(
  existing: NotebookData | undefined,
  input: NotebookMergeInput = {},
): NotebookData {
  const prev = normalizeNotebook(existing);
  const now = keepTs(input.now) ?? Date.now();
  const projectMap = new Map<string, NotebookProject>();
  for (const p of prev.projects) projectMap.set(normalizePathForMatch(p.path), { ...p });

  const addProject = (pathRaw: string, nameRaw?: string) => {
    const path = oneLine(pathRaw);
    const key = normalizePathForMatch(path);
    if (!path || !key) return;
    const current = projectMap.get(key);
    if (current) {
      if (!current.name && nameRaw) current.name = oneLine(nameRaw);
      return;
    }
    projectMap.set(key, { path, name: oneLine(nameRaw) || baseNameAny(path) || path });
  };

  for (const p of input.projects ?? []) addProject(p.path, p.name);

  const sessionMap = new Map<string, NotebookSessionNote>();
  for (const s of prev.sessions) sessionMap.set(s.id, { ...s });

  for (const live of input.sessions ?? []) {
    const id = oneLine(live.id);
    if (!id) continue;
    const old = sessionMap.get(id);
    const rec: NotebookSessionNote = old ? { ...old } : { id };
    const title = oneLine(live.title);
    if (title) rec.title = title;
    const directory = oneLine(live.directory);
    if (directory) {
      rec.directory = directory;
      addProject(directory);
    }
    if (live.updated !== undefined) rec.updated = live.updated;
    if (live.busy !== undefined) rec.busy = live.busy;
    if (live.idle !== undefined) rec.idle = live.idle;
    if (live.outcome !== undefined) rec.outcome = live.outcome;
    if (live.archived !== undefined) rec.archived = live.archived;
    sessionMap.set(id, rec);
  }

  const projects = [...projectMap.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path),
  );
  const sessions = [...sessionMap.values()].sort(
    (a, b) => (b.updated ?? 0) - (a.updated ?? 0) || a.id.localeCompare(b.id),
  );

  return {
    version: 1,
    updatedAt: now,
    roots: input.roots && input.roots.length ? [...input.roots] : [...prev.roots],
    projects,
    sessions,
  };
}

function appendNotebookSessionLines(lines: string[], s: NotebookSessionNote): void {
  const activity = deriveActivity({
    busy: s.busy,
    idle: s.idle,
    updated: s.updated,
    outcome: s.outcome,
    archived: s.archived,
  });
  lines.push(
    `- **${oneLine(s.title) || "(untitled)"}** (\`${s.id}\`) — ${activity.label}; updated ${formatTs(s.updated)}`,
  );
  if (s.directory) lines.push(`  - directory: ${oneLine(s.directory)}`);
  if (s.role) lines.push(`  - role: ${oneLine(s.role)}`);
  if (s.note) lines.push(`  - note: ${oneLine(s.note)}`);
  if (s.noteUpdatedAt !== undefined) lines.push(`  - note updated: ${formatTs(s.noteUpdatedAt)}`);
}

export function renderNotebookMarkdown(dataRaw: NotebookData): string {
  const data = normalizeNotebook(dataRaw);
  const lines: string[] = [];
  lines.push("# Sessions notebook");
  lines.push("");
  lines.push(`Updated: ${data.updatedAt ? formatTs(data.updatedAt) : "-"}`);
  if (data.roots.length) lines.push(`Roots: ${data.roots.map((r) => `\`${oneLine(r)}\``).join(", ")}`);
  lines.push("");
  lines.push("## Projects");
  lines.push("");

  const sortedProjects = [...data.projects].sort(
    (a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path),
  );
  const projectKeys = new Set(sortedProjects.map((p) => normalizePathForMatch(p.path)));
  const assigned = new Set<string>();
  const byDir = new Map<string, NotebookSessionNote[]>();
  for (const s of data.sessions) {
    const key = normalizePathForMatch(s.directory);
    if (!key || !projectKeys.has(key)) continue;
    const list = byDir.get(key) ?? [];
    list.push(s);
    byDir.set(key, list);
    assigned.add(s.id);
  }

  if (sortedProjects.length === 0) {
    lines.push('_No projects registered. Run `sessions_notebook({action: "refresh"})`._');
    lines.push("");
  }

  for (const p of sortedProjects) {
    lines.push(`### ${oneLine(p.name)} (\`${oneLine(p.path)}\`)`);
    lines.push(`description: ${p.description ? oneLine(p.description) : "—"}`);
    const list = byDir.get(normalizePathForMatch(p.path)) ?? [];
    if (list.length === 0) {
      lines.push("_no sessions_");
      lines.push("");
      continue;
    }
    lines.push("");
    for (const s of list) appendNotebookSessionLines(lines, s);
    lines.push("");
  }

  const other = data.sessions.filter((s) => !assigned.has(s.id));
  if (other.length > 0) {
    lines.push("## Other sessions");
    lines.push("");
    for (const s of other) appendNotebookSessionLines(lines, s);
    lines.push("");
  }

  return lines.join("\n").replace(/\n+$/, "\n");
}

export function writeNotebookFiles(paths: NotebookPaths, data: NotebookData): void {
  mkdirSync(dirname(paths.jsonPath), { recursive: true });
  mkdirSync(dirname(paths.mdPath), { recursive: true });
  writeFileSync(paths.jsonPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  writeFileSync(paths.mdPath, renderNotebookMarkdown(data), "utf8");
}

export function notebookHints(data: NotebookData | undefined): SessionHints {
  const hints: SessionHints = new Map();
  for (const s of normalizeNotebook(data).sessions) {
    const parts: string[] = [];
    if (s.role) parts.push(`role: ${oneLine(s.role)}`);
    if (s.note) parts.push(`note: ${oneLine(s.note)}`);
    if (parts.length) hints.set(s.id, parts.join("; "));
  }
  return hints;
}

/** Best-effort hints from the current project's notebook for sessions_list/prompt/status annotations. */
export function loadNotebookHints(
  ctx: SessionsContextLike | undefined,
  options: SessionsPluginOptions = {},
  home: string = homedir(),
): SessionHints {
  try {
    const projectDir = oneLine(ctx?.location?.directory);
    if (!projectDir) return new Map();
    const paths = resolveNotebookPaths(projectDir, options, home);
    return notebookHints(readNotebookFile(paths.jsonPath));
  } catch {
    return new Map();
  }
}

export function resolveProject(projects: NotebookProject[], query: unknown): NotebookProject {
  const q = oneLine(query);
  if (!q) throw new Error("project is required");
  const qLower = q.toLowerCase();

  const exactName = projects.filter((p) => p.name.toLowerCase() === qLower);
  if (exactName.length === 1) return exactName[0];

  const qPath = normalizePathForMatch(expandDirQuery(q));
  const exactPath = projects.filter((p) => normalizePathForMatch(p.path) === qPath);
  if (exactPath.length === 1) return exactPath[0];

  const matches = projects.filter(
    (p) => p.name.toLowerCase().includes(qLower) || normalizePathForMatch(p.path).includes(qPath),
  );
  if (matches.length === 1) return matches[0];

  if (matches.length === 0) {
    const known = projects.length
      ? projects.map((p, i) => `${i + 1}. ${p.name}  ${p.path}`).join("\n")
      : "(none registered)";
    throw new Error(`project not found: "${q}". Known projects:\n${known}`);
  }

  const list = matches.map((p, i) => `${i + 1}. ${p.name}  ${p.path}`).join("\n");
  throw new Error(`multiple projects match "${q}":\n${list}\nSpecify a more specific name or path.`);
}

export interface NotebookRefreshResult {
  data: NotebookData;
  list: ListResult;
  paths: NotebookPaths;
  projectsFound: number;
  roots: string[];
}

export function notebookPathsFor(
  ctx: SessionsContextLike | undefined,
  options: SessionsPluginOptions = {},
  home: string = homedir(),
): NotebookPaths {
  const projectDir = oneLine(ctx?.location?.directory) || process.cwd();
  return resolveNotebookPaths(projectDir, options, home);
}

/** Re-scan roots and live sessions (DB/API), merge with existing notebook, save JSON + Markdown. */
export async function refreshNotebook(
  ctx: SessionsContextLike | undefined,
  options: SessionsPluginOptions = {},
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  now: number = Date.now(),
): Promise<NotebookRefreshResult> {
  const projectDir = oneLine(ctx?.location?.directory) || process.cwd();
  const paths = resolveNotebookPaths(projectDir, options, home);
  const roots = resolveProjectRoots(options, env, home, projectDir);
  const scanned = scanProjects(roots);
  const maxLimit = normalizeLimit(options.maxLimit, MAX_LIST_LIMIT, MAX_LIST_LIMIT);
  const list = await listSessions(ctx, options, { limit: maxLimit }, env, home);
  const existing = readNotebookFile(paths.jsonPath);
  const data = mergeNotebook(existing, { roots, projects: scanned, sessions: list.sessions, now });
  writeNotebookFiles(paths, data);
  return { data, list, paths, projectsFound: scanned.length, roots };
}

export interface NotebookShowResult {
  data: NotebookData;
  paths: NotebookPaths;
  exists: boolean;
  markdown: string;
}

export function showNotebook(
  ctx: SessionsContextLike | undefined,
  options: SessionsPluginOptions = {},
  home: string = homedir(),
): NotebookShowResult {
  const paths = notebookPathsFor(ctx, options, home);
  const exists = existsSync(paths.jsonPath);
  const data = exists ? readNotebookFile(paths.jsonPath) : emptyNotebook();
  return { data, paths, exists, markdown: renderNotebookMarkdown(data) };
}

export interface SetProjectInput {
  project?: unknown;
  description?: unknown;
  note?: unknown;
}

export interface SetProjectResult {
  data: NotebookData;
  paths: NotebookPaths;
  project: NotebookProject;
}

export function setProjectNote(
  ctx: SessionsContextLike | undefined,
  options: SessionsPluginOptions = {},
  input: SetProjectInput = {},
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  now: number = Date.now(),
): SetProjectResult {
  const hasDesc = typeof input.description === "string" || typeof input.note === "string";
  if (!hasDesc) throw new Error("set_project requires description (or note)");
  const descRaw = typeof input.description === "string" ? input.description : (input.note as string);

  const projectDir = oneLine(ctx?.location?.directory) || process.cwd();
  const paths = resolveNotebookPaths(projectDir, options, home);
  const existing = readNotebookFile(paths.jsonPath);
  const roots = resolveProjectRoots(options, env, home, projectDir);
  const scanned = scanProjects(roots);
  const merged = mergeNotebook(existing, { roots, projects: scanned, sessions: [], now });
  const project = resolveProject(merged.projects, input.project);

  const description = cleanText(descRaw);
  if (description) project.description = description;
  else delete project.description;
  merged.updatedAt = now;

  writeNotebookFiles(paths, merged);
  return { data: merged, paths, project };
}

export interface SetSessionNoteInput extends ResolveInput {
  role?: unknown;
  note?: unknown;
}

export interface SetSessionNoteResult {
  data: NotebookData;
  paths: NotebookPaths;
  session: SessionSummary;
}

/** Set role/note for a session (by sessionID or title/+pick), save JSON + Markdown. */
export async function setSessionNote(
  ctx: SessionsContextLike | undefined,
  options: SessionsPluginOptions = {},
  input: SetSessionNoteInput = {},
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  now: number = Date.now(),
): Promise<SetSessionNoteResult> {
  const hasRole = typeof input.role === "string";
  const hasNote = typeof input.note === "string";
  if (!hasRole && !hasNote) throw new Error("set_session requires role and/or note");

  const projectDir = oneLine(ctx?.location?.directory) || process.cwd();
  const paths = resolveNotebookPaths(projectDir, options, home);
  const existing = readNotebookFile(paths.jsonPath);
  const roots = resolveProjectRoots(options, env, home, projectDir);
  const scanned = scanProjects(roots);
  const maxLimit = normalizeLimit(options.maxLimit, MAX_LIST_LIMIT, MAX_LIST_LIMIT);
  let summary: SessionSummary;

  const explicitId = oneLine(input.sessionID);
  if (explicitId) {
    let info: SessionSummary | undefined;
    let getErr = "";
    if (ctx?.session && typeof ctx.session.get === "function") {
      try {
        info = (await fetchSessionInfo(ctx.session, explicitId)).summary;
      } catch (e) {
        getErr = errorMessage(e);
      }
    }
    if (!info) info = notebookSessionAsSummary(existing.sessions.find((s) => s.id === explicitId));
    if (!info) {
      const listed = await listSessions(ctx, options, { limit: maxLimit }, env, home);
      info = listed.sessions.find((s) => s.id === explicitId);
    }
    if (!info) throw new Error(`session not found: ${explicitId}${getErr ? ` (${getErr})` : ""}`);
    summary = info;
  } else {
    if (!oneLine(input.title)) throw new Error("set_session requires sessionID or title (non-empty)");
    const listed = await listSessions(ctx, options, { title: input.title, limit: maxLimit }, env, home);
    const known = new Map<string, SessionSummary>();
    for (const s of existing.sessions) {
      const sum = notebookSessionAsSummary(s);
      if (sum) known.set(sum.id, sum);
    }
    for (const s of listed.sessions) known.set(s.id, s);
    const candidates = sortSessions(filterSessions([...known.values()], { title: input.title }, home));

    let choice: SessionChoice;
    try {
      choice = resolveSessionChoice(candidates, { title: input.title, pick: input.pick }, home);
    } catch (e) {
      if (e instanceof SessionResolutionError && listed.sessions.length === 0 && listed.notes.length > 0) {
        throw new SessionResolutionError(`${e.message}\nsource notes: ${listed.notes.join("; ")}`, e.candidates);
      }
      throw e;
    }
    summary = choice.session;
    if (ctx?.session && typeof ctx.session.get === "function") {
      try {
        summary = (await fetchSessionInfo(ctx.session, summary.id)).summary;
      } catch {
        // keep the known listing/notebook summary
      }
    }
  }

  const data = mergeNotebook(existing, { roots, projects: scanned, sessions: [summary], now });
  const rec = data.sessions.find((s) => s.id === summary.id);
  if (!rec) throw new Error(`failed to update notebook entry for session ${summary.id}`);
  if (hasRole) {
    const role = cleanText(input.role);
    if (role) rec.role = role;
    else delete rec.role;
  }
  if (hasNote) {
    const note = cleanText(input.note);
    if (note) rec.note = note;
    else delete rec.note;
  }
  rec.noteUpdatedAt = now;
  data.updatedAt = now;

  writeNotebookFiles(paths, data);
  return { data, paths, session: summary };
}

export function formatNotebookHeader(paths: NotebookPaths, data: NotebookData): string {
  const roles = data.sessions.filter((s) => s.role || s.note).length;
  return (
    `notebook: ${paths.jsonPath}\n` +
    `markdown: ${paths.mdPath}\n` +
    `projects: ${data.projects.length}; sessions: ${data.sessions.length}; annotated: ${roles}; updated: ${formatTs(data.updatedAt)}`
  );
}
