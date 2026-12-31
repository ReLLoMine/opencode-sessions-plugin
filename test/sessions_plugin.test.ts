import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sessionsPlugin from "../src/index.ts";

const BASE = 1700000000000;

interface DbRow {
  id: string;
  parent_id?: string | null;
  title?: string | null;
  directory?: string | null;
  time_created?: number;
  time_updated: number;
  time_busy?: number | null;
  time_idle?: number | null;
  idle_outcome?: string | null;
  time_archived?: number | null;
}

async function loadSqlite(): Promise<any | undefined> {
  try {
    const mod: any = await import("node:sqlite");
    return typeof mod.DatabaseSync === "function" ? mod : undefined;
  } catch {
    return undefined;
  }
}

function createDb(sqlite: any, dbPath: string, rows: DbRow[]): void {
  const db = new sqlite.DatabaseSync(dbPath);
  try {
    db.exec(
      "CREATE TABLE session_v2 (" +
        "id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, " +
        "time_created INTEGER, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER, " +
        "idle_outcome TEXT, time_archived INTEGER)",
    );
    const stmt = db.prepare(
      "INSERT INTO session_v2 (id, parent_id, title, directory, time_created, time_updated, " +
        "time_busy, time_idle, idle_outcome, time_archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const r of rows) {
      stmt.run(
        r.id,
        r.parent_id ?? null,
        r.title ?? null,
        r.directory ?? "",
        r.time_created ?? r.time_updated,
        r.time_updated,
        r.time_busy ?? null,
        r.time_idle ?? null,
        r.idle_outcome ?? null,
        r.time_archived ?? null,
      );
    }
  } finally {
    db.close();
  }
}

function execDb(sqlite: any, dbPath: string, sql: string, ...params: unknown[]): void {
  const db = new sqlite.DatabaseSync(dbPath);
  try {
    db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

interface ApiImpl {
  list?: (input: any) => Promise<any>;
  get?: (input: any) => Promise<any>;
  prompt?: (input: any) => Promise<any>;
}

function apiRowFromDb(r: DbRow): any {
  return {
    id: r.id,
    title: r.title ?? undefined,
    location: { directory: r.directory ?? "" },
    time: {
      created: r.time_created ?? r.time_updated,
      updated: r.time_updated,
      ...(r.time_busy != null ? { busy: r.time_busy } : {}),
      ...(r.time_idle != null ? { idle: r.time_idle } : {}),
      ...(r.time_archived != null ? { archived: r.time_archived } : {}),
    },
    ...(r.idle_outcome ? { outcome: r.idle_outcome } : {}),
    agent: "build",
    model: { providerID: "test-provider", id: "test-model" },
    cost: 0.5,
  };
}

async function setupPlugin(options: Record<string, unknown>, projectDir: string, apiImpl: ApiImpl = {}) {
  const registered = new Map<string, any>();
  let namespace = "";
  const calls = { list: [] as any[], get: [] as any[], prompt: [] as any[] };

  const editor = {
    list: () => [],
    get: () => undefined,
    namespace: (ns: any) => {
      namespace = ns.name;
    },
    add: (tool: any) => {
      registered.set(tool.name, tool);
    },
    update: () => undefined,
    remove: () => undefined,
  };

  const session: any = {};
  if (apiImpl.list) {
    session.list = async (input: any) => {
      calls.list.push(input);
      return apiImpl.list!(input);
    };
  }
  if (apiImpl.get) {
    session.get = async (input: any) => {
      calls.get.push(input);
      return apiImpl.get!(input);
    };
  }
  if (apiImpl.prompt) {
    session.prompt = async (input: any) => {
      calls.prompt.push(input);
      return apiImpl.prompt!(input);
    };
  }

  const ctx: any = {
    options,
    location: { directory: projectDir },
    session,
    tool: {
      transform: async (cb: any) => {
        cb(editor);
        return { dispose: async () => undefined };
      },
    },
  };

  const rawCleanup = await sessionsPlugin.setup(ctx);
  const cleanup = async () => {
    if (typeof rawCleanup === "function") await rawCleanup();
  };
  return { tools: registered, namespace, calls, cleanup };
}

async function runTool(
  tools: Map<string, any>,
  name: string,
  input: Record<string, unknown>,
  context: Record<string, unknown> = {},
): Promise<string> {
  const tool = tools.get(name);
  assert.ok(tool, `tool ${name} must be registered`);
  const res = await tool.execute(input, { signal: new AbortController().signal, ...context });
  assert.equal(typeof res?.content, "string");
  return res.content as string;
}

async function waitFor(fn: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("waitFor timed out");
}

test("plugin: registers id, sessions namespace and list/prompt/status/notebook tools", async () => {
  const base = mkdtempSync(join(tmpdir(), "sessions-reg-"));
  try {
    assert.equal(sessionsPlugin.id, "opencode-sessions-plugin");
    const { tools, namespace, cleanup } = await setupPlugin({ sessionsDb: join(base, "missing.db") }, base);
    assert.equal(namespace, "sessions");
    assert.deepEqual([...tools.keys()].sort(), ["list", "notebook", "prompt", "status"]);
    for (const tool of tools.values()) assert.equal(tool.options.namespace, "sessions");
    await cleanup();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("plugin: sessions_list reads DB session_v2, filters dir/title, sorts, caps and excludes child/archived", async (t) => {
  const sqlite = await loadSqlite();
  if (!sqlite) return t.skip("node:sqlite unavailable");
  const base = mkdtempSync(join(tmpdir(), "sessions-list-"));
  try {
    const dbPath = join(base, "opencode.db");
    createDb(sqlite, dbPath, [
      {
        id: "ses_a",
        title: "Fix login bug",
        directory: "/work/Workplace/proj-a",
        time_created: BASE + 100,
        time_updated: BASE + 3000,
        time_busy: BASE + 2500,
        time_idle: BASE + 2000,
        idle_outcome: "succeeded",
      },
      { id: "ses_b", title: "Review login PR", directory: "/work/Workplace/proj-b", time_updated: BASE + 2000 },
      { id: "ses_child", parent_id: "ses_a", title: "Subtask login", directory: "/work/Workplace/proj-a", time_updated: BASE + 4000 },
      {
        id: "ses_arch",
        title: "Old archived",
        directory: "/work/Workplace/proj-a",
        time_updated: BASE + 5000,
        time_archived: BASE + 4500,
      },
    ]);
    const { tools, calls } = await setupPlugin({ sessionsDb: dbPath }, base, {
      list: async () => ({ data: [], cursor: {} }),
    });

    const all = await runTool(tools, "list", {});
    assert.match(all, new RegExp(`2 session\\(s\\) matched, showing 2 \\(limit 20; source: db; db: ${dbPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`));
    assert.ok(all.indexOf("ses_a") < all.indexOf("ses_b"), "newest updated first");
    assert.ok(all.includes("1. ses_a  "));
    assert.ok(all.includes("Fix login bug"));
    assert.ok(all.includes("/work/Workplace/proj-a"));
    assert.ok(!all.includes("ses_child"));
    assert.ok(!all.includes("ses_arch"));
    assert.equal(calls.list.length, 0, "API not touched when DB returns matches");

    const filtered = await runTool(tools, "list", { dir: "Workplace/", title: "LOGIN", limit: 1 });
    assert.match(filtered, /^2 session\(s\) matched, showing 1 \(limit 1; source: db;/);
    assert.match(filtered, /; filter: dir contains "Workplace\/", title contains "LOGIN"\)/);
    assert.ok(filtered.includes("1. ses_a"));
    assert.ok(!filtered.includes("ses_b"));

    const byDir = await runTool(tools, "list", { dir: "proj-b" });
    assert.ok(byDir.includes("ses_b"));
    assert.ok(!byDir.includes("ses_a"));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("plugin: sessions_list falls back to ctx.session.list (with pagination guard) when DB missing or has no matches", async (t) => {
  const sqlite = await loadSqlite();
  if (!sqlite) return t.skip("node:sqlite unavailable");
  const base = mkdtempSync(join(tmpdir(), "sessions-api-"));
  try {
    const dbPath = join(base, "opencode.db");
    createDb(sqlite, dbPath, [
      { id: "ses_db", title: "DB only", directory: "/work/Workplace/proj-a", time_updated: BASE + 1000 },
    ]);
    const { tools, calls } = await setupPlugin({ sessionsDb: dbPath }, base, {
      list: async () => ({
        data: [
          {
            id: "ses_api",
            title: "API session",
            location: { directory: "/work/Workplace/proj-a" },
            time: { created: BASE, updated: BASE + 9000 },
          },
          {
            id: "ses_api_child",
            parentID: "ses_x",
            title: "API child",
            location: { directory: "/work/Workplace/proj-a" },
            time: { updated: BASE + 9500 },
          },
        ],
        cursor: { next: null },
      }),
    });
    assert.ok(!existsSync(dbPath) === false);

    // DB has rows but none match title "API": fallback to API.
    const res = await runTool(tools, "list", { title: "API" });
    assert.match(res, /source: api/);
    assert.match(res, /note: db: no sessions matched; falling back to session\.list/);
    assert.ok(res.includes("ses_api"));
    assert.ok(!res.includes("ses_api_child"));
    assert.equal(calls.list.length, 1);
    assert.deepEqual(calls.list[0], { limit: 100, order: "desc" });

    // Missing DB -> API directly, paginating once and stopping on repeated cursor.
    const { tools: tools2, calls: calls2 } = await setupPlugin({ sessionsDb: join(base, "missing.db") }, base, {
      list: async (input: any) => {
        if (!input.cursor) {
          return {
            data: [{ id: "p1", title: "Paged one", location: { directory: "/p" }, time: { updated: BASE + 2000 } }],
            cursor: { next: "cursor-2" },
          };
        }
        return {
          data: [{ id: "p2", title: "Paged two", location: { directory: "/p" }, time: { updated: BASE + 1000 } }],
          cursor: { next: "cursor-2" },
        };
      },
    });
    const paged = await runTool(tools2, "list", { title: "Paged" });
    assert.ok(paged.includes("0.session") === false);
    assert.match(paged, /2 session\(s\) matched/);
    assert.ok(paged.includes("p1") && paged.includes("p2"));
    assert.equal(calls2.list.length, 2);
    assert.equal(calls2.list[1].cursor, "cursor-2");
    assert.match(paged, /note: db: database not found/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("plugin: sessions_prompt resolves title/pick/exact/id, validates via get, sends steer or default delivery", async (t) => {
  const sqlite = await loadSqlite();
  if (!sqlite) return t.skip("node:sqlite unavailable");
  const base = mkdtempSync(join(tmpdir(), "sessions-prompt-"));
  try {
    const dbPath = join(base, "opencode.db");
    const rows: DbRow[] = [
      { id: "ses_a", title: "Fix login bug", directory: "/work/Workplace/proj-a", time_updated: BASE + 3000, time_busy: BASE + 1500, time_idle: BASE + 2000, idle_outcome: "succeeded" },
      { id: "ses_d1", title: "Deploy backend", directory: "/work/Workplace/proj-a", time_updated: BASE + 3000 },
      { id: "ses_d2", title: "Deploy backend", directory: "/work/Workplace/proj-a", time_updated: BASE + 2000 },
      { id: "ses_d3", title: "Deploy backend docs", directory: "/work/Workplace/proj-a", time_updated: BASE + 1000 },
      { id: "ses_d4", title: "Deploy backend docs archive", directory: "/work/Workplace/proj-a", time_updated: BASE + 500 },
    ];
    createDb(sqlite, dbPath, rows);
    const byId = new Map(rows.map((r) => [r.id, r]));

    const { tools, calls } = await setupPlugin({ sessionsDb: dbPath }, base, {
      get: async ({ sessionID }: any) => {
        const row = byId.get(sessionID);
        if (!row) throw new Error(`not found: ${sessionID}`);
        return apiRowFromDb(row);
      },
      prompt: async (input: any) => ({ id: "msg_1", type: "user", sessionID: input.sessionID, delivery: input.delivery ?? "queue" }),
    });

    // default steer=true
    const sent = await runTool(tools, "prompt", { title: "Fix login bug", text: "Please continue" });
    assert.match(sent, /^prompted: ses_a$/m);
    assert.match(sent, /^resolved: single$/m);
    assert.match(sent, /^delivery: steer$/m);
    assert.match(sent, /^inbox: msg_1 user steer$/m);
    assert.deepEqual(calls.get.at(-1), { sessionID: "ses_a" });
    assert.deepEqual(calls.prompt.at(-1), { sessionID: "ses_a", text: "Please continue", delivery: "steer" });

    // steer=false omits delivery entirely
    const normal = await runTool(tools, "prompt", { sessionID: "ses_a", text: "Queue this", steer: false });
    assert.match(normal, /^resolved: id$/m);
    assert.match(normal, /^delivery: default$/m);
    const payload = calls.prompt.at(-1);
    assert.deepEqual(payload, { sessionID: "ses_a", text: "Queue this" });
    assert.equal("delivery" in payload, false);

    // empty text is rejected before any get/prompt
    const promptCount = calls.prompt.length;
    const getCount = calls.get.length;
    for (const text of ["", "   ", undefined]) {
      await assert.rejects(runTool(tools, "prompt", { sessionID: "ses_a", text: text as any }), /text is required and must not be empty/);
    }
    assert.equal(calls.prompt.length, promptCount);
    assert.equal(calls.get.length, getCount);

    // missing explicit session -> session.get error, no prompt call
    await assert.rejects(
      runTool(tools, "prompt", { sessionID: "ses_missing", text: "hi" }),
      /session not found: ses_missing/,
    );
    assert.equal(calls.prompt.length, promptCount);

    // ambiguous title -> clear error listing candidates, no prompt call
    await assert.rejects(
      runTool(tools, "prompt", { title: "Deploy", text: "go" }),
      (e: any) =>
        /multiple sessions match title "Deploy"/.test(e.message) &&
        /1\. ses_d1 /.test(e.message) &&
        /2\. ses_d2 /.test(e.message) &&
        /3\. ses_d3 /.test(e.message) &&
        /pick: <1-based index>/.test(e.message),
    );
    assert.equal(calls.prompt.length, promptCount);

    // pick is 1-based among title matches sorted newest-updated first
    const picked = await runTool(tools, "prompt", { title: "Deploy", pick: 2, text: "go" });
    assert.match(picked, /^prompted: ses_d2$/m);
    assert.match(picked, /^resolved: pick$/m);
    assert.deepEqual(calls.prompt.at(-1), { sessionID: "ses_d2", text: "go", delivery: "steer" });

    // unique exact title wins over partial matches
    const exact = await runTool(tools, "prompt", { title: "Deploy backend docs", text: "go" });
    assert.match(exact, /^prompted: ses_d3$/m);
    assert.match(exact, /^resolved: exact$/m);

    // no match
    await assert.rejects(runTool(tools, "prompt", { title: "no such session", text: "go" }), /no session found with title matching/);
    await assert.rejects(runTool(tools, "prompt", { text: "go" }), /requires sessionID or title/);

    // status via ctx.session.get
    const status = await runTool(tools, "status", { sessionID: "ses_a" });
    assert.match(status, /^id: ses_a$/m);
    assert.match(status, /^title: Fix login bug$/m);
    assert.match(status, /^status: idle since .*\(succeeded\)$/m);
    assert.match(status, /^agent: build$/m);
    assert.match(status, /^model: test-provider\/test-model$/m);
    await assert.rejects(runTool(tools, "status", {}), /sessionID is required/);
    await assert.rejects(runTool(tools, "status", { sessionID: "ses_missing" }), /session not found: ses_missing/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("plugin: notebook refresh/set/show persists JSON+Markdown, annotates list/status, preserves notes on refresh", async (t) => {
  const sqlite = await loadSqlite();
  if (!sqlite) return t.skip("node:sqlite unavailable");
  const base = mkdtempSync(join(tmpdir(), "sessions-nb-plugin-"));
  try {
    const workRoot = join(base, "Workplace");
    const alphaDir = join(workRoot, "proj-alpha");
    const betaDir = join(workRoot, "proj-beta");
    const otherDir = join(base, "Other", "proj-x");
    const projectDir = join(base, "pilot");
    for (const d of [alphaDir, betaDir, otherDir, projectDir]) mkdirSync(d, { recursive: true });

    const dbPath = join(base, "opencode.db");
    const rows: DbRow[] = [
      {
        id: "ses_a",
        title: "Fix login bug",
        directory: alphaDir,
        time_updated: BASE + 3000,
        time_busy: BASE + 2500,
        time_idle: BASE + 2000,
        idle_outcome: "succeeded",
      },
      { id: "ses_b", title: "Deploy backend", directory: betaDir, time_updated: BASE + 2000, time_idle: BASE + 1900, idle_outcome: "succeeded" },
      { id: "ses_c", title: "Outside task", directory: otherDir, time_updated: BASE + 1000 },
    ];
    createDb(sqlite, dbPath, rows);

    const { tools, calls } = await setupPlugin(
      { sessionsDb: dbPath, projectRoots: [workRoot], notebookDir: ".tools" },
      projectDir,
      {
        get: async ({ sessionID }: any) => {
          const row = rows.find((r) => r.id === sessionID);
          if (!row) throw new Error(`not found: ${sessionID}`);
          return apiRowFromDb(row);
        },
        prompt: async (input: any) => ({ id: "m1", type: "user", delivery: input.delivery }),
      },
    );

    const jsonPath = join(projectDir, ".tools", "sessions-notebook.json");
    const mdPath = join(projectDir, ".tools", "sessions-notebook.md");

    // show before refresh
    const emptyShow = await runTool(tools, "notebook", {});
    assert.ok(emptyShow.includes("not created yet"));
    assert.ok(emptyShow.includes("_No projects registered"));
    assert.equal(existsSync(jsonPath), false);

    // refresh scans roots + DB sessions, writes JSON and MD
    const refreshed = await runTool(tools, "notebook", { action: "refresh" });
    assert.ok(existsSync(jsonPath));
    assert.ok(existsSync(mdPath));
    assert.ok(refreshed.includes(`notebook: ${jsonPath}`));
    assert.ok(refreshed.includes(`markdown: ${mdPath}`));
    assert.match(refreshed, /projects: 3; sessions: 3; annotated: 0/);
    assert.ok(refreshed.includes(`roots: ${workRoot}; scanned projects: 2`));
    assert.match(refreshed, /^### proj-alpha \(/m);
    assert.match(refreshed, /^### proj-beta \(/m);
    assert.match(refreshed, /^### proj-x \(/m);
    assert.match(refreshed, /\*\*Fix login bug\*\* \(`ses_a`\) — busy since /);
    assert.match(refreshed, /\*\*Deploy backend\*\* \(`ses_b`\) — idle since .*\(succeeded\)/);

    const snapshot = JSON.parse(readFileSync(jsonPath, "utf8"));
    assert.equal(snapshot.version, 1);
    assert.deepEqual(snapshot.roots, [workRoot]);
    assert.deepEqual(snapshot.projects.map((p: any) => p.name).sort(), ["proj-alpha", "proj-beta", "proj-x"]);
    assert.deepEqual(snapshot.sessions.map((s: any) => s.id).sort(), ["ses_a", "ses_b", "ses_c"]);
    assert.match(readFileSync(mdPath, "utf8"), /^# Sessions notebook$/m);

    // set_project description
    const projSet = await runTool(tools, "notebook", {
      action: "set_project",
      project: "proj-alpha",
      description: "Auth service",
    });
    assert.match(projSet, /^description: Auth service$/m);
    let saved = JSON.parse(readFileSync(jsonPath, "utf8"));
    assert.equal(saved.projects.find((p: any) => p.name === "proj-alpha").description, "Auth service");

    // set_session role+note
    const sessSet = await runTool(tools, "notebook", {
      action: "set_session",
      sessionID: "ses_a",
      role: "backend dev",
      note: "Implementing login",
    });
    assert.match(sessSet, /annotated: 1/);
    assert.match(sessSet, /- role: backend dev/);
    assert.match(sessSet, /- note: Implementing login/);
    saved = JSON.parse(readFileSync(jsonPath, "utf8"));
    const savedA = saved.sessions.find((s: any) => s.id === "ses_a");
    assert.equal(savedA.role, "backend dev");
    assert.equal(savedA.note, "Implementing login");
    assert.equal(typeof savedA.noteUpdatedAt, "number");
    const noteUpdatedAt = savedA.noteUpdatedAt;

    // list + status annotate notebook role/note
    const listed = await runTool(tools, "list", { title: "login" });
    assert.ok(listed.includes("[role: backend dev; note: Implementing login]"));
    const status = await runTool(tools, "status", { sessionID: "ses_a" });
    assert.match(status, /^notebook: role: backend dev; note: Implementing login$/m);

    // prompt ambiguity error includes notebook hints
    execDb(
      sqlite,
      dbPath,
      "INSERT INTO session_v2 (id, parent_id, title, directory, time_created, time_updated, time_busy, time_idle, idle_outcome, time_archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      "ses_dup",
      null,
      "Fix login duplicate",
      betaDir,
      BASE + 3500,
      BASE + 3500,
      null,
      null,
      null,
      null,
    );
    await runTool(tools, "notebook", { action: "refresh" });
    await assert.rejects(
      runTool(tools, "prompt", { title: "login", text: "go" }),
      (e: any) => /multiple sessions match title "login"/.test(e.message) && /\[role: backend dev; note: Implementing login\]/.test(e.message),
    );
    assert.equal(calls.prompt.length, 0);

    // DB title/activity update + refresh preserves manual notes
    execDb(
      sqlite,
      dbPath,
      "UPDATE session_v2 SET title = ?, time_updated = ?, time_busy = ?, time_idle = ?, idle_outcome = ? WHERE id = ?",
      "Fix login bug v2",
      BASE + 5000,
      BASE + 4500,
      BASE + 4800,
      "succeeded",
      "ses_a",
    );
    await runTool(tools, "notebook", { action: "refresh" });
    saved = JSON.parse(readFileSync(jsonPath, "utf8"));
    const updatedA = saved.sessions.find((s: any) => s.id === "ses_a");
    assert.equal(updatedA.title, "Fix login bug v2");
    assert.equal(updatedA.role, "backend dev");
    assert.equal(updatedA.note, "Implementing login");
    assert.equal(updatedA.noteUpdatedAt, noteUpdatedAt);
    assert.equal(updatedA.updated, BASE + 5000);
    assert.equal(updatedA.busy, BASE + 4500);
    assert.equal(updatedA.idle, BASE + 4800);
    assert.match(readFileSync(mdPath, "utf8"), /Fix login bug v2/);
    assert.match(readFileSync(mdPath, "utf8"), /- role: backend dev/);

    // set_session by title; empty role clears it
    await runTool(tools, "notebook", { action: "set_session", title: "Deploy backend", role: "reviewer" });
    saved = JSON.parse(readFileSync(jsonPath, "utf8"));
    assert.equal(saved.sessions.find((s: any) => s.id === "ses_b").role, "reviewer");
    await runTool(tools, "notebook", { action: "set_session", sessionID: "ses_b", role: "" });
    saved = JSON.parse(readFileSync(jsonPath, "utf8"));
    assert.equal("role" in saved.sessions.find((s: any) => s.id === "ses_b"), false);
    assert.ok(saved.sessions.find((s: any) => s.id === "ses_b").noteUpdatedAt > 0);

    // clear project description
    await runTool(tools, "notebook", { action: "set_project", project: "proj-alpha", description: "" });
    saved = JSON.parse(readFileSync(jsonPath, "utf8"));
    assert.equal("description" in saved.projects.find((p: any) => p.name === "proj-alpha"), false);

    // show renders persisted notebook
    const shown = await runTool(tools, "notebook", { action: "show" });
    assert.ok(!shown.includes("not created yet"));
    assert.ok(shown.includes("Fix login bug v2"));
    assert.match(shown, /- note: Implementing login/);

    // validation errors
    await assert.rejects(runTool(tools, "notebook", { action: "set_session", sessionID: "ses_a" }), /requires role and\/or note/);
    await assert.rejects(runTool(tools, "notebook", { action: "set_session", role: "x" }), /requires sessionID or title/);
    await assert.rejects(runTool(tools, "notebook", { action: "set_session", title: "no such", role: "x" }), /no session found/);
    await assert.rejects(
      runTool(tools, "notebook", { action: "set_session", sessionID: "ses_nope", role: "x" }),
      /session not found: ses_nope/,
    );
    await assert.rejects(runTool(tools, "notebook", { action: "set_project", project: "proj-alpha" }), /requires description/);
    await assert.rejects(
      runTool(tools, "notebook", { action: "set_project", project: "nope", description: "x" }),
      (e: any) => /project not found: "nope"/.test(e.message) && /proj-alpha/.test(e.message),
    );
    await assert.rejects(runTool(tools, "notebook", { action: "set_project", description: "x" }), /project is required/);
    await assert.rejects(runTool(tools, "notebook", { action: "explode" }), /unknown action: "explode"/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("plugin: notebook set_session resolves explicit sessionID via ctx.session.get even when not in DB/list", async () => {
  const base = mkdtempSync(join(tmpdir(), "sessions-nb-api-"));
  try {
    const projectDir = join(base, "pilot");
    mkdirSync(projectDir, { recursive: true });
    const { tools, calls } = await setupPlugin(
      { sessionsDb: join(base, "missing.db"), projectRoots: [join(base, "no-roots")] },
      projectDir,
      {
        get: async ({ sessionID }: any) => ({
          id: sessionID,
          title: "API-only session",
          location: { directory: join(base, "Workplace", "proj-z") },
          time: { created: BASE, updated: BASE + 100, idle: BASE + 100 },
          outcome: "succeeded",
        }),
      },
    );
    const res = await runTool(tools, "notebook", {
      action: "set_session",
      sessionID: "ses_api_only",
      role: "researcher",
      note: "Checking API",
    });
    assert.match(res, /annotated: 1/);
    assert.equal(calls.get.length, 1);
    assert.equal(calls.get[0].sessionID, "ses_api_only");
    const saved = JSON.parse(readFileSync(join(projectDir, ".tools", "sessions-notebook.json"), "utf8"));
    const rec = saved.sessions.find((s: any) => s.id === "ses_api_only");
    assert.equal(rec.title, "API-only session");
    assert.equal(rec.role, "researcher");
    assert.ok(saved.projects.some((p: any) => p.name === "proj-z"));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("plugin: sessions_prompt marks target session in agent-sessions.json after success only", async () => {
  const base = mkdtempSync(join(tmpdir(), "sessions-delegated-plugin-"));
  try {
    const projectDir = join(base, "pilot");
    mkdirSync(projectDir, { recursive: true });
    const calls = { prompt: 0 };
    let failPromptFor = "";
    const { tools } = await setupPlugin(
      { sessionsDb: join(base, "missing.db"), notebookDir: ".tg-agent", projectRoots: [join(base, "no-roots")] },
      projectDir,
      {
        get: async ({ sessionID }: any) => {
          if (sessionID === "ses_missing") throw new Error("not found");
          return {
            id: sessionID,
            title: `Session ${sessionID}`,
            location: { directory: join(base, "Workplace", "proj-a") },
            time: { created: BASE, updated: BASE + 100 },
          };
        },
        prompt: async (input: any) => {
          calls.prompt++;
          if (input.sessionID === failPromptFor) throw new Error("prompt rejected");
          return { id: "m1", type: "user", delivery: input.delivery };
        },
      },
    );
    const registry = join(projectDir, ".tg-agent", "agent-sessions.json");

    const res = await runTool(tools, "prompt", { sessionID: "ses_target", text: "go" });
    assert.match(res, new RegExp(`^prompted: ses_target$`, "m"));
    assert.ok(res.includes(`delegated-registry: ${registry}`));
    assert.ok(existsSync(registry));
    let data = JSON.parse(readFileSync(registry, "utf8"));
    assert.equal(data.version, 1);
    assert.equal(data.sessions.ses_target.title, "Session ses_target");
    assert.equal(data.sessions.ses_target.directory, join(base, "Workplace", "proj-a"));
    assert.equal(data.sessions.ses_target.count, 1);
    const firstUpdated = data.sessions.ses_target.updatedAt;

    // second prompt to same session updates updatedAt and count
    await new Promise((r) => setTimeout(r, 5));
    await runTool(tools, "prompt", { sessionID: "ses_target", text: "again", steer: false });
    data = JSON.parse(readFileSync(registry, "utf8"));
    assert.equal(data.sessions.ses_target.count, 2);
    assert.ok(data.sessions.ses_target.updatedAt >= firstUpdated);

    // failed prompt (no get / rejected prompt) must not be recorded
    await assert.rejects(runTool(tools, "prompt", { sessionID: "ses_missing", text: "hi" }), /session not found/);
    failPromptFor = "ses_rejected";
    await assert.rejects(runTool(tools, "prompt", { sessionID: "ses_rejected", text: "hi" }), /prompt rejected/);
    data = JSON.parse(readFileSync(registry, "utf8"));
    assert.equal("ses_missing" in data.sessions, false);
    assert.equal("ses_rejected" in data.sessions, false);
    assert.equal(calls.prompt, 3); // target, target, rejected (missing fails before prompt)

    // no temp files left after atomic writes
    assert.deepEqual(
      readdirSync(join(projectDir, ".tg-agent")).filter((n) => n.endsWith(".tmp")),
      [],
    );

    // custom agentSessionsFile option overrides the default location
    const custom = join(base, "custom", "delegated.json");
    const alt = await setupPlugin(
      { sessionsDb: join(base, "missing.db"), agentSessionsFile: custom },
      projectDir,
      {
        get: async ({ sessionID }: any) => ({ id: sessionID, title: "Alt", location: { directory: projectDir }, time: { updated: BASE } }),
        prompt: async () => ({ id: "m2", type: "user" }),
      },
    );
    await runTool(alt.tools, "prompt", { sessionID: "ses_alt", text: "go" });
    assert.ok(existsSync(custom));
    assert.ok(JSON.parse(readFileSync(custom, "utf8")).sessions.ses_alt);
    assert.equal("ses_alt" in JSON.parse(readFileSync(registry, "utf8")).sessions, false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("plugin: sessions_prompt marks registry before prompt and rolls back on failure", async () => {
  const base = mkdtempSync(join(tmpdir(), "sessions-pre-mark-"));
  try {
    const projectDir = join(base, "pilot");
    mkdirSync(projectDir, { recursive: true });
    const registry = join(projectDir, ".tg-agent", "agent-sessions.json");
    mkdirSync(join(projectDir, ".tg-agent"), { recursive: true });
    writeFileSync(
      registry,
      JSON.stringify({ version: 1, updatedAt: 1, sessions: { ses_prev: { updatedAt: Date.now(), count: 1 } } }),
      "utf8",
    );
    let seenDuringPrompt = "";
    const { tools } = await setupPlugin(
      { sessionsDb: join(base, "missing.db"), notebookDir: ".tg-agent", projectRoots: [join(base, "no-roots")] },
      projectDir,
      {
        get: async ({ sessionID }: any) => ({
          id: sessionID,
          title: `Session ${sessionID}`,
          location: { directory: projectDir },
          time: { updated: BASE },
        }),
        prompt: async (input: any) => {
          seenDuringPrompt = readFileSync(registry, "utf8");
          if (input.sessionID === "ses_fail") throw new Error("prompt rejected");
          return { id: "m1", type: "user", delivery: input.delivery };
        },
      },
    );

    await runTool(tools, "prompt", { sessionID: "ses_new", text: "go" });
    const seen = JSON.parse(seenDuringPrompt);
    assert.ok(seen.sessions.ses_new, "delegated session must be recorded before ctx.session.prompt runs");
    assert.ok(seen.sessions.ses_prev, "previous registry entries preserved");

    await assert.rejects(runTool(tools, "prompt", { sessionID: "ses_fail", text: "go" }), /prompt rejected/);
    const afterFail = JSON.parse(readFileSync(registry, "utf8"));
    assert.ok(afterFail.sessions.ses_new);
    assert.ok(afterFail.sessions.ses_prev);
    assert.equal("ses_fail" in afterFail.sessions, false, "failed prompt must roll the registry back");

    // When the registry file did not exist before a failed prompt, rollback removes it.
    const fresh = join(base, "fresh-registry.json");
    const alt = await setupPlugin(
      { sessionsDb: join(base, "missing.db"), agentSessionsFile: fresh },
      projectDir,
      {
        get: async ({ sessionID }: any) => ({ id: sessionID, title: "Alt", location: { directory: projectDir }, time: { updated: BASE } }),
        prompt: async () => {
          throw new Error("fresh prompt rejected");
        },
      },
    );
    await assert.rejects(runTool(alt.tools, "prompt", { sessionID: "ses_fail2", text: "go" }), /fresh prompt rejected/);
    assert.equal(existsSync(fresh), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("plugin: sessions_prompt watcher notifies calling session after target busy->idle", async () => {
  const base = mkdtempSync(join(tmpdir(), "sessions-watch-int-"));
  try {
    const projectDir = join(base, "pilot");
    mkdirSync(projectDir, { recursive: true });
    const now = Date.now();
    let targetBusy = false;
    const states = new Map<string, any>([
      [
        "ses_init",
        { id: "ses_init", title: "Pilot", location: { directory: projectDir }, time: { created: now - 1000, updated: now, idle: now - 100 }, outcome: "succeeded" },
      ],
      [
        "ses_target",
        {
          id: "ses_target",
          title: "Delegated Worker",
          location: { directory: projectDir },
          time: { created: now - 1000, updated: now, busy: now - 500, idle: now - 200 },
          outcome: "succeeded",
        },
      ],
    ]);
    const promptCalls: any[] = [];
    const { tools, calls, cleanup } = await setupPlugin(
      { sessionsDb: join(base, "missing.db"), notebookDir: ".tg-agent", watchIntervalMs: 20, watchTimeoutMs: 60_000 },
      projectDir,
      {
        get: async ({ sessionID }: any) => {
          const st = states.get(sessionID);
          if (!st) throw new Error(`not found: ${sessionID}`);
          if (sessionID === "ses_target" && targetBusy) {
            return { ...st, time: { ...st.time, busy: Date.now(), idle: st.time.idle } };
          }
          return st;
        },
        prompt: async (input: any) => {
          promptCalls.push(input);
          if (input.sessionID === "ses_target") targetBusy = true;
          return { id: `m${promptCalls.length}`, type: "user", delivery: input.delivery };
        },
      },
    );
    try {
      const out = await runTool(tools, "prompt", { sessionID: "ses_target", text: "do work" }, { sessionID: "ses_init" });
      assert.match(out, /^prompted: ses_target$/m);
      assert.match(out, /^watch: scheduled$/m);
      // Wait until watcher polls and observes busy.
      await waitFor(() => calls.get.filter((c: any) => c.sessionID === "ses_target").length >= 2);
      await new Promise((r) => setTimeout(r, 40));

      // Target finishes: idle timestamp is after prompt time, outcome updated.
      targetBusy = false;
      const st = states.get("ses_target");
      states.set("ses_target", {
        ...st,
        time: { ...st.time, busy: Date.now() - 10, idle: Date.now() + 1000 },
        outcome: "succeeded",
      });
      await waitFor(() => promptCalls.some((p) => p.sessionID === "ses_init"));
      const notice = promptCalls.find((p) => p.sessionID === "ses_init")!;
      assert.equal(
        notice.text,
        "[sessions] Делегированная сессия «Delegated Worker» (ses_target) завершила работу: outcome=succeeded. " +
          "Проверь результат (sessions_status) и реши, что сообщить в чат.",
      );
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(promptCalls.filter((p) => p.sessionID === "ses_init").length, 1, "no duplicate notification");
      const wf = JSON.parse(readFileSync(join(projectDir, ".tg-agent", "session-watchers.json"), "utf8"));
      assert.deepEqual(wf.watchers, {});
    } finally {
      await cleanup();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("plugin: sessions_prompt watcher can be disabled via notify=false or notifyOnComplete=false", async () => {
  const base = mkdtempSync(join(tmpdir(), "sessions-watch-off-"));
  try {
    const projectDir = join(base, "pilot");
    mkdirSync(projectDir, { recursive: true });
    const now = Date.now();
    const mkFake = () => ({
      get: async ({ sessionID }: any) => ({
        id: sessionID,
        title: sessionID === "ses_t" ? "Worker" : "Pilot",
        location: { directory: projectDir },
        time: { created: now, updated: now, idle: now },
        outcome: "succeeded",
      }),
      prompt: async (input: any) => {
        fakePrompts.push(input);
        return { id: "m1", type: "user", delivery: input.delivery };
      },
    });
    let fakePrompts: any[] = [];
    const one = await setupPlugin(
      { sessionsDb: join(base, "missing.db"), notebookDir: ".tg-agent", watchIntervalMs: 15 },
      projectDir,
      mkFake(),
    );
    try {
      fakePrompts = [];
      const out = await runTool(one.tools, "prompt", { sessionID: "ses_t", text: "go", notify: false }, { sessionID: "ses_init" });
      assert.match(out, /^prompted: ses_t$/m);
      assert.doesNotMatch(out, /watch: scheduled/);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(fakePrompts.filter((p) => p.sessionID === "ses_init").length, 0);
    } finally {
      await one.cleanup();
    }

    fakePrompts = [];
    const off = await setupPlugin(
      { sessionsDb: join(base, "missing.db"), notebookDir: ".tg-agent", watchIntervalMs: 15, notifyOnComplete: false },
      projectDir,
      mkFake(),
    );
    try {
      const out = await runTool(off.tools, "prompt", { sessionID: "ses_t", text: "go" }, { sessionID: "ses_init" });
      assert.match(out, /^prompted: ses_t$/m);
      assert.doesNotMatch(out, /watch: scheduled/);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(fakePrompts.filter((p) => p.sessionID === "ses_init").length, 0);
    } finally {
      await off.cleanup();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
