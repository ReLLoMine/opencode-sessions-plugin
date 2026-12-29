import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_SESSIONS_MAX,
  AGENT_SESSIONS_TTL_MS,
  buildPromptPayload,
  defaultOpenCodeDbPath,
  deriveActivity,
  emptyNotebook,
  filterSessions,
  formatCandidateLines,
  formatListResult,
  formatPromptResult,
  formatStatusResult,
  formatTs,
  markAgentSession,
  mergeAgentSessionRegistry,
  mergeNotebook,
  notebookHints,
  normalizeApiSession,
  normalizeApiSessions,
  normalizeLimit,
  normalizeNotebook,
  normalizePathForMatch,
  normalizeTs,
  parseRootsList,
  readAgentSessionsFile,
  readNotebookFile,
  renderNotebookMarkdown,
  resolveAgentSessionsPath,
  resolveNotebookPaths,
  resolveProject,
  resolveProjectRoots,
  resolveSessionChoice,
  scanProjects,
  sessionFromDbRow,
  sessionLine,
  sessionsFromApiResponse,
  sortSessions,
  type NotebookData,
  type SessionSummary,
} from "../src/core.ts";

test("core: defaultOpenCodeDbPath resolves env / platform paths", () => {
  assert.equal(defaultOpenCodeDbPath({ OPENCODE_DATA_DIR: "/data/oc" }, "/home/u", "linux"), join("/data/oc", "opencode.db"));
  assert.equal(defaultOpenCodeDbPath({ XDG_DATA_HOME: "/xdg" }, "/home/u", "linux"), join("/xdg", "opencode", "opencode.db"));
  assert.equal(
    defaultOpenCodeDbPath({ LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "C:\\Users\\u", "win32"),
    join("C:\\Users\\u\\AppData\\Local", "opencode", "opencode.db"),
  );
  assert.equal(
    defaultOpenCodeDbPath({}, "/home/u", "darwin"),
    join("/home/u", "Library", "Application Support", "opencode", "opencode.db"),
  );
  assert.equal(defaultOpenCodeDbPath({}, "/home/u", "linux"), join("/home/u", ".local", "share", "opencode", "opencode.db"));
  // Linux ignores LOCALAPPDATA; win32 without LOCALAPPDATA falls back to home.
  assert.equal(defaultOpenCodeDbPath({ LOCALAPPDATA: "/x" }, "/home/u", "linux"), join("/home/u", ".local", "share", "opencode", "opencode.db"));
  assert.equal(defaultOpenCodeDbPath({}, "/home/u", "win32"), join("/home/u", ".local", "share", "opencode", "opencode.db"));
});

test("core: normalizeTs handles seconds, milliseconds and invalid values", () => {
  assert.equal(normalizeTs(1700000000), 1700000000000);
  assert.equal(normalizeTs(1700000000123), 1700000000123);
  assert.equal(normalizeTs(0), undefined);
  assert.equal(normalizeTs(-5), undefined);
  assert.equal(normalizeTs(Number.NaN), undefined);
  assert.equal(normalizeTs("1700000000"), undefined);
  assert.equal(formatTs(undefined), "-");
  assert.equal(formatTs(1700000000000), "2023-11-14T22:13:20Z");
});

test("core: normalizeApiSession maps SessionInfo and legacy/flat rows", () => {
  const s = normalizeApiSession({
    id: "ses_1",
    title: " Hello ",
    location: { directory: "/work/proj" },
    time: { created: 1700000000, updated: 1700000001000, busy: 1700000002000, idle: 1700000003000 },
    outcome: "succeeded",
  });
  assert.deepEqual(s, {
    id: "ses_1",
    title: "Hello",
    directory: "/work/proj",
    created: 1700000000000,
    updated: 1700000001000,
    busy: 1700000002000,
    idle: 1700000003000,
    outcome: "succeeded",
  });

  const flat = normalizeApiSession({ id: "ses_2", directory: "/flat", time_created: 1000, time_updated: 2000, time_busy: 1500 });
  assert.deepEqual(flat, { id: "ses_2", directory: "/flat", created: 1000000, updated: 2000000, busy: 1500000 });
  assert.equal(normalizeApiSession({ id: "" }), undefined);
  assert.equal(normalizeApiSession(null), undefined);

  const rows = normalizeApiSessions([
    { id: "a", title: "Top", location: { directory: "/p" }, time: { updated: 3 } },
    { id: "child", parentID: "a", title: "Child", location: { directory: "/p" } },
    { id: "arch", title: "Archived", time: { updated: 4, archived: 5 } },
    { id: "a", title: "Duplicate", location: { directory: "/p" } },
  ]);
  assert.deepEqual(rows.map((r) => r.id), ["a"]);
  assert.deepEqual(sessionsFromApiResponse({ data: [{ id: "x" }], cursor: {} }).map((r) => r.id), ["x"]);
  assert.deepEqual(sessionsFromApiResponse([{ id: "y" }]).map((r) => r.id), ["y"]);
  assert.deepEqual(sessionsFromApiResponse({ data: "nope" }), []);

  const db = sessionFromDbRow({
    id: "ses_db",
    title: "DB session",
    directory: "/work/db",
    time_created: 1700000000000,
    time_updated: 1700000005000,
    time_busy: 1700000002000,
    time_idle: 1700000004000,
    idle_outcome: "interrupted",
    time_archived: null,
  });
  assert.deepEqual(db, {
    id: "ses_db",
    title: "DB session",
    directory: "/work/db",
    created: 1700000000000,
    updated: 1700000005000,
    busy: 1700000002000,
    idle: 1700000004000,
    outcome: "interrupted",
  });
});

const S: SessionSummary[] = [
  { id: "s1", title: "Fix login bug", directory: "/home/u/Workplace/proj-a", updated: 300 },
  { id: "s2", title: "Review login PR", directory: "/home/u/Workplace/proj-b", updated: 200 },
  { id: "s3", title: "Notebook design", directory: "/home/u/Projects/proj-c", updated: 100 },
  { id: "s4", updated: 50 },
];

test("core: filterSessions by dir substring/prefix, title substring, ~ and cross-platform slashes", () => {
  const ids = (list: SessionSummary[]) => list.map((s) => s.id);
  assert.deepEqual(ids(filterSessions(S, {}, "/home/u")), ["s1", "s2", "s3", "s4"]);
  assert.deepEqual(ids(filterSessions(S, { dir: "/home/u/Workplace" }, "/home/u")), ["s1", "s2"]);
  assert.deepEqual(ids(filterSessions(S, { dir: "/home/u/Workplace/" }, "/home/u")), ["s1", "s2"]);
  assert.deepEqual(ids(filterSessions(S, { dir: "WORKPLACE" }, "/home/u")), ["s1", "s2"]);
  assert.deepEqual(ids(filterSessions(S, { dir: "proj-a" }, "/home/u")), ["s1"]);
  assert.deepEqual(ids(filterSessions(S, { dir: "~" }, "/home/u")), ["s1", "s2", "s3"]);
  assert.deepEqual(ids(filterSessions(S, { title: "LOGIN" }, "/home/u")), ["s1", "s2"]);
  assert.deepEqual(ids(filterSessions(S, { dir: "proj-b", title: "login" }, "/home/u")), ["s2"]);
  assert.deepEqual(ids(filterSessions(S, { title: "fix" }, "/home/u")), ["s1"]);
  assert.deepEqual(ids(filterSessions(S, { dir: "missing" }, "/home/u")), []);
  assert.deepEqual(ids(filterSessions(S, { title: "untitled" }, "/home/u")), []);

  const win = [{ id: "w", title: "Win", directory: "C:\\Users\\u\\Workplace\\proj", updated: 1 }];
  assert.equal(normalizePathForMatch("C:\\Users\\u\\Workplace\\proj\\"), "c:/users/u/workplace/proj");
  assert.deepEqual(ids(filterSessions(win, { dir: "workplace/proj" }, "C:\\Users\\u")), ["w"]);
  assert.deepEqual(ids(filterSessions(win, { dir: "^" }, "C:\\Users\\u")), []);
});

test("core: sortSessions newest first, missing updated last, id tie-break; normalizeLimit clamps", () => {
  const sorted = sortSessions([
    { id: "b", updated: 100 },
    { id: "a", updated: 100 },
    { id: "c" },
    { id: "d", updated: 300 },
  ]);
  assert.deepEqual(sorted.map((s) => s.id), ["d", "a", "b", "c"]);

  assert.equal(normalizeLimit(undefined), 20);
  assert.equal(normalizeLimit(0), 20);
  assert.equal(normalizeLimit("5"), 5);
  assert.equal(normalizeLimit(1000), 100);
  assert.equal(normalizeLimit(0.5), 1);
  assert.equal(normalizeLimit(70, 20, 50), 50);
  assert.equal(normalizeLimit(undefined, 100, 50), 50);
});

const TITLE_SESSIONS: SessionSummary[] = [
  { id: "a", title: "Deploy backend", updated: 300, directory: "/p" },
  { id: "b", title: "Deploy backend", updated: 200, directory: "/p" },
  { id: "c", title: "Deploy backend docs", updated: 100, directory: "/p" },
  { id: "e", title: "Deploy backend docs archive", updated: 50, directory: "/p" },
  { id: "d", title: "Review plugin", updated: 400, directory: "/p" },
];

test("core: resolveSessionChoice explicit id, single, exact, pick and errors", () => {
  assert.equal(resolveSessionChoice(TITLE_SESSIONS, { sessionID: "d" }).mode, "id");
  assert.equal(resolveSessionChoice(TITLE_SESSIONS, { sessionID: "d" }).session.title, "Review plugin");
  assert.deepEqual(resolveSessionChoice(TITLE_SESSIONS, { sessionID: "zzz" }).session, { id: "zzz" });

  const single = resolveSessionChoice(TITLE_SESSIONS, { title: "review" });
  assert.equal(single.mode, "single");
  assert.equal(single.session.id, "d");

  // Unique exact title wins even when other titles partially match it.
  const exact = resolveSessionChoice(TITLE_SESSIONS, { title: "Deploy backend docs" });
  assert.equal(exact.mode, "exact");
  assert.equal(exact.session.id, "c");

  const pick1 = resolveSessionChoice(TITLE_SESSIONS, { title: "Deploy", pick: 1 });
  assert.equal(pick1.mode, "pick");
  assert.equal(pick1.session.id, "a");
  assert.deepEqual(pick1.candidates.map((s) => s.id), ["a", "b", "c", "e"]);
  assert.equal(resolveSessionChoice(TITLE_SESSIONS, { title: "Deploy", pick: 3 }).session.id, "c");
  assert.equal(resolveSessionChoice(TITLE_SESSIONS, { title: "Deploy", pick: "2" }).session.id, "b");

  assert.throws(
    () => resolveSessionChoice(TITLE_SESSIONS, { title: "Deploy" }),
    (e: any) => /multiple sessions match title "Deploy"/.test(e.message) && /1\. a /.test(e.message) && /3\. c /.test(e.message) && /pick:/.test(e.message),
  );
  assert.throws(
    () => resolveSessionChoice(TITLE_SESSIONS, { title: "Deploy" }, "/home/u", new Map([["b", "role: docs; note: writing guide"]])),
    /\[role: docs; note: writing guide\]/,
  );
  assert.throws(
    () => resolveSessionChoice(TITLE_SESSIONS, { title: "Deploy", pick: 5 }),
    (e: any) => /pick 5 is out of range/.test(e.message) && /1\. a /.test(e.message),
  );
  for (const pick of [0, -1, 1.5]) {
    assert.throws(() => resolveSessionChoice(TITLE_SESSIONS, { title: "Deploy", pick }), /positive 1-based/);
  }
  assert.throws(() => resolveSessionChoice(TITLE_SESSIONS, { title: "nope" }), /no session found/);
  assert.throws(() => resolveSessionChoice(TITLE_SESSIONS, { title: "nope", pick: 1 }), /no session found/);
  assert.throws(() => resolveSessionChoice(TITLE_SESSIONS, {}), /requires sessionID or title/);
  assert.throws(() => resolveSessionChoice(TITLE_SESSIONS, { title: "   " }), /requires sessionID or title/);
});

test("core: deriveActivity busy/idle/archived logic and status formatting", () => {
  assert.equal(deriveActivity({ busy: 2000, idle: 1000 }).state, "busy");
  assert.match(deriveActivity({ busy: 2000000000000, idle: 1000 }).label, /^busy since /);
  assert.equal(deriveActivity({ busy: 2000 }).state, "busy");
  const idle = deriveActivity({ busy: 1000, idle: 2000000000000, outcome: "succeeded" });
  assert.equal(idle.state, "idle");
  assert.match(idle.label, /^idle since .*\(succeeded\)$/);
  assert.equal(deriveActivity({ archived: 5000 }).state, "archived");
  assert.equal(deriveActivity({ updated: 1700000000000 }).label, `updated ${formatTs(1700000000000)} (activity unknown)`);
  assert.equal(deriveActivity({}).label, "activity unknown");

  const status = formatStatusResult(
    {
      summary: {
        id: "ses_1",
        title: "Telegram Agent",
        directory: "/p",
        created: 1700000000000,
        updated: 1700000005000,
        busy: 1700000001000,
        idle: 1700000004000,
        outcome: "succeeded",
      },
      raw: { agent: "copilot", model: { providerID: "github-copilot", id: "gpt-5" }, cost: 0.25, parentID: "ses_parent" },
    },
    "role: bot; note: triage",
  );
  assert.match(status, /^id: ses_1$/m);
  assert.match(status, /^title: Telegram Agent$/m);
  assert.match(status, /^status: idle since .*\(succeeded\)$/m);
  assert.match(status, /^parent: ses_parent$/m);
  assert.match(status, /^agent: copilot$/m);
  assert.match(status, /^model: github-copilot\/gpt-5$/m);
  assert.match(status, /^cost: \$0\.25$/m);
  assert.match(status, /^notebook: role: bot; note: triage$/m);
});

test("core: formatting helpers and prompt payload", () => {
  const line = sessionLine(S[0], 2, "role: dev; note: auth");
  assert.match(line, /^2\. s1  .*proj-a  Fix login bug  \[role: dev; note: auth\]$/);
  assert.match(formatCandidateLines(TITLE_SESSIONS.slice(0, 2)), /^1\. a /);
  assert.match(formatCandidateLines(TITLE_SESSIONS.slice(0, 2)), /\n2\. b /);

  const list = formatListResult(
    { sessions: [S[0]], total: 2, limit: 1, source: "db", dbPath: "/db/opencode.db", notes: ["db: note"] },
    { dir: "/home/u/Workplace", title: "login" },
    new Map([["s1", "role: dev"]]),
  );
  assert.match(list, /2 session\(s\) matched, showing 1 \(limit 1; source: db; db: \/db\/opencode\.db; filter: dir contains "\/home\/u\/Workplace", title contains "login"\)/);
  assert.match(list, /\[role: dev\]/);
  assert.match(list, /^note: db: note$/m);
  const empty = formatListResult({ sessions: [], total: 0, limit: 20, source: "none", dbPath: "", notes: [] });
  assert.match(empty, /no sessions found/);

  const prompt = formatPromptResult({
    session: S[0],
    mode: "pick",
    candidates: [S[0]],
    delivery: "steer",
    inbox: { id: "msg_1", type: "user", delivery: "steer" },
  });
  assert.match(prompt, /^prompted: s1$/m);
  assert.match(prompt, /^resolved: pick$/m);
  assert.match(prompt, /^delivery: steer$/m);
  assert.match(prompt, /^inbox: msg_1 user steer$/m);

  assert.deepEqual(buildPromptPayload("s1", "hello"), { sessionID: "s1", text: "hello", delivery: "steer" });
  const normal = buildPromptPayload("s1", "hello", false);
  assert.deepEqual(normal, { sessionID: "s1", text: "hello" });
  assert.equal("delivery" in normal, false);
});

test("core: notebook paths, roots and env parsing", () => {
  const paths = resolveNotebookPaths("/p/proj", {});
  assert.equal(paths.dir, join("/p/proj", ".tools"));
  assert.equal(paths.jsonPath, join(paths.dir, "sessions-notebook.json"));
  assert.equal(paths.mdPath, join(paths.dir, "sessions-notebook.md"));
  assert.equal(resolveNotebookPaths("/p/proj", { notebookDir: ".notes" }).dir, join("/p/proj", ".notes"));
  assert.equal(resolveNotebookPaths("/p/proj", { notebookDir: "/abs/nb" }).dir, "/abs/nb");

  assert.deepEqual(resolveProjectRoots({}, {}, "/home/u", "/p"), [join("/home/u", "Workplace")]);
  assert.deepEqual(resolveProjectRoots({ projectRoots: ["~/Work", "/opt/projects"] }, {}, "/home/u", "/p"), [
    join("/home/u", "Work"),
    "/opt/projects",
  ]);
  assert.deepEqual(resolveProjectRoots({ projectRoots: "~/A:~/B" }, {}, "/home/u", "/p", "linux"), [
    join("/home/u", "A"),
    join("/home/u", "B"),
  ]);
  assert.deepEqual(resolveProjectRoots({ roots: ["rel"] }, {}, "/home/u", "/p"), [join("/p", "rel")]);
  assert.deepEqual(resolveProjectRoots({}, { OPENCODE_SESSIONS_ROOTS: "/a:/b" }, "/home/u", "/p", "linux"), ["/a", "/b"]);
  assert.deepEqual(resolveProjectRoots({}, { OPENCODE_SESSIONS_ROOTS: "C:\\a;D:\\b" }, "/home/u", "/p", "win32"), ["C:\\a", "D:\\b"]);
  // options win over env
  assert.deepEqual(resolveProjectRoots({ projectRoots: ["/opt/x"] }, { OPENCODE_SESSIONS_ROOTS: "/env" }, "/home/u", "/p"), ["/opt/x"]);
  assert.deepEqual(parseRootsList("/a:/b:", "linux"), ["/a", "/b"]);
  assert.deepEqual(parseRootsList("a;b", "win32"), ["a", "b"]);
});

test("core: scanProjects scans immediate subdirs, skips hidden/node_modules, includes self-project root", () => {
  const base = mkdtempSync(join(tmpdir(), "sessions-scan-"));
  try {
    const root = join(base, "Workplace");
    mkdirSync(join(root, "proj-b"), { recursive: true });
    mkdirSync(join(root, "proj-a"), { recursive: true });
    mkdirSync(join(root, ".hidden"), { recursive: true });
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(root, "README.md"), "root files are ignored");

    const single = join(base, "single-project");
    mkdirSync(join(single, ".git"), { recursive: true });
    mkdirSync(join(single, "src"), { recursive: true });

    const found = scanProjects([root, single, join(base, "missing")]);
    const names = found.map((p) => p.name);
    assert.ok(names.includes("proj-a"));
    assert.ok(names.includes("proj-b"));
    assert.ok(names.includes("single-project"), "root with .git is a project itself");
    assert.ok(!names.includes(".hidden"));
    assert.ok(!names.includes("node_modules"));
    assert.ok(!names.includes("pkg"));
    assert.ok(!names.includes("src"), "children of a project root are not projects");
    assert.equal(found.length, 3);
    assert.equal(found[0].name.localeCompare(found[1].name) <= 0, true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("core: notebook normalize/merge preserves manual notes and refreshes activity", () => {
  assert.deepEqual(normalizeNotebook(undefined), emptyNotebook());
  assert.deepEqual(normalizeNotebook("garbage"), emptyNotebook());

  const existing: NotebookData = {
    version: 1,
    updatedAt: 111,
    roots: ["/roots"],
    projects: [{ path: "/p/proj-a", name: "proj-a", description: "Core API" }],
    sessions: [
      { id: "a", title: "Old A", directory: "/p/proj-a", updated: 100, role: "backend", note: "do auth", noteUpdatedAt: 111 },
      { id: "old", title: "Old preserved", updated: 50, role: "reviewer", note: "done" },
    ],
  };

  const merged = mergeNotebook(existing, {
    roots: ["/roots"],
    projects: [
      { path: "/p/proj-a", name: "proj-a" },
      { path: "/p/proj-b", name: "proj-b" },
    ],
    sessions: [
      {
        id: "a",
        title: "New A title",
        directory: "/p/proj-a",
        updated: 500,
        busy: 450,
        idle: 400,
        outcome: "succeeded",
      },
      { id: "b", title: "Task B", directory: "/p/proj-b", updated: 600, idle: 600, outcome: "succeeded" },
      { id: "c", title: "Outside", directory: "/other/proj-x", updated: 400 },
    ],
    now: 999,
  });

  assert.equal(merged.updatedAt, 999);
  assert.deepEqual(merged.roots, ["/roots"]);
  const projA = merged.projects.find((p) => p.name === "proj-a");
  assert.equal(projA?.description, "Core API");
  assert.ok(merged.projects.some((p) => p.name === "proj-b"));
  assert.ok(merged.projects.some((p) => p.path === "/other/proj-x"), "session directory registers a project");

  assert.deepEqual(merged.sessions.map((s) => s.id), ["b", "a", "c", "old"]);
  const a = merged.sessions.find((s) => s.id === "a")!;
  assert.equal(a.title, "New A title");
  assert.equal(a.updated, 500);
  assert.equal(a.busy, 450);
  assert.equal(a.idle, 400);
  assert.equal(a.outcome, "succeeded");
  assert.equal(a.role, "backend");
  assert.equal(a.note, "do auth");
  assert.equal(a.noteUpdatedAt, 111);
  const old = merged.sessions.find((s) => s.id === "old")!;
  assert.equal(old.role, "reviewer");
  assert.equal(old.note, "done");

  const md = renderNotebookMarkdown(merged);
  assert.match(md, /^# Sessions notebook$/m);
  assert.match(md, /^### proj-a \(`\/p\/proj-a`\)$/m);
  assert.match(md, /^description: Core API$/m);
  assert.match(md, /\*\*New A title\*\* \(`a`\) — busy since .*updated .*/);
  assert.match(md, /- role: backend/);
  assert.match(md, /- note: do auth/);
  assert.match(md, /\*\*Task B\*\* \(`b`\) — idle since .*\(succeeded\)/);
  assert.match(md, /^### proj-x \(`\/other\/proj-x`\)$/m);
  assert.match(md, /^## Other sessions$/m);
  assert.match(md, /\*\*Old preserved\*\* \(`old`\)/);

  const hints = notebookHints(merged);
  assert.equal(hints.get("a"), "role: backend; note: do auth");
  assert.equal(hints.has("b"), false);

  // normalized notebook drops bad entries
  const norm = normalizeNotebook({
    updatedAt: 5,
    roots: ["/a", "/a", ""],
    projects: [{ path: "/p", name: "" }, { path: "" }, null],
    sessions: [{ id: "x", role: " dev ", note: " hi " }, { id: "x", role: "dup" }, { id: "" }],
  });
  assert.equal(norm.updatedAt, 5);
  assert.deepEqual(norm.roots, ["/a"]);
  assert.equal(norm.projects.length, 1);
  assert.equal(norm.projects[0].name, "p");
  assert.deepEqual(norm.sessions.map((s) => s.id), ["x"]);
  assert.equal(norm.sessions[0].role, "dev");
  assert.equal(norm.sessions[0].note, "hi");
});

test("core: readNotebookFile handles missing and corrupt files", () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-nb-"));
  try {
    assert.deepEqual(readNotebookFile(join(dir, "missing.json")), emptyNotebook());
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{ not json");
    assert.throws(() => readNotebookFile(bad), /cannot parse notebook/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("core: resolveProject exact/partial/ambiguous/not found", () => {
  const projects = [
    { path: "/home/u/Workplace/proj-alpha", name: "proj-alpha", description: "A" },
    { path: "/home/u/Workplace/proj-beta", name: "proj-beta" },
    { path: "/home/u/Other/alpha-tools", name: "alpha-tools" },
  ];
  assert.equal(resolveProject(projects, "proj-alpha").name, "proj-alpha");
  assert.equal(resolveProject(projects, "PROJ-BETA").name, "proj-beta");
  assert.equal(resolveProject(projects, "/home/u/Workplace/proj-beta").name, "proj-beta");
  assert.equal(resolveProject(projects, "Other/alpha").name, "alpha-tools");
  assert.equal(resolveProject(projects, "beta").name, "proj-beta");
  // exact name beats substring matches
  assert.equal(resolveProject(projects, "alpha-tools").name, "alpha-tools");
  assert.throws(() => resolveProject(projects, "proj"), (e: any) => /multiple projects match/.test(e.message) && /proj-alpha/.test(e.message) && /proj-beta/.test(e.message));
  assert.throws(() => resolveProject(projects, "missing"), (e: any) => /project not found/.test(e.message) && /proj-alpha/.test(e.message));
  assert.throws(() => resolveProject(projects, ""), /project is required/);
});

test("core: delegated agent sessions registry normalizes, prunes by TTL/max and merges atomically", () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-delegated-"));
  try {
    const now = 1_700_000_000_000;
    assert.equal(resolveAgentSessionsPath("/p/pilot", { notebookDir: ".tg-agent" }), join("/p/pilot", ".tg-agent", "agent-sessions.json"));
    assert.equal(
      resolveAgentSessionsPath("/p/pilot", { notebookDir: ".tg-agent", agentSessionsFile: "custom/list.json" }),
      join("/p/pilot", "custom", "list.json"),
    );
    assert.equal(
      resolveAgentSessionsPath("/p/pilot", { agentSessionsFile: "/abs/agent-sessions.json" }),
      "/abs/agent-sessions.json",
    );

    // merge creates/updates an entry, increments count and keeps title/directory
    let reg = mergeAgentSessionRegistry(undefined, { id: "ses_a", title: " Task A ", directory: "/p/a" }, now, AGENT_SESSIONS_TTL_MS, AGENT_SESSIONS_MAX);
    assert.equal(reg.updatedAt, now);
    assert.equal(reg.sessions.ses_a.updatedAt, now);
    assert.equal(reg.sessions.ses_a.title, "Task A");
    assert.equal(reg.sessions.ses_a.directory, "/p/a");
    assert.equal(reg.sessions.ses_a.count, 1);
    reg = mergeAgentSessionRegistry(reg, { id: "ses_a" }, now + 1000, AGENT_SESSIONS_TTL_MS, AGENT_SESSIONS_MAX);
    assert.equal(reg.sessions.ses_a.count, 2);
    assert.equal(reg.sessions.ses_a.updatedAt, now + 1000);

    // TTL prunes old entries on merge; fresh entry stays
    reg.sessions.old = { updatedAt: now - AGENT_SESSIONS_TTL_MS - 1 };
    reg = mergeAgentSessionRegistry(reg, { id: "ses_b" }, now + 2000, AGENT_SESSIONS_TTL_MS, AGENT_SESSIONS_MAX);
    assert.equal("old" in reg.sessions, false);
    assert.ok(reg.sessions.ses_a && reg.sessions.ses_b);

    // max keeps only the newest entries
    const many: any = { version: 1, updatedAt: now, sessions: {} };
    for (let i = 0; i < 5; i++) many.sessions[`s${i}`] = { updatedAt: now - i * 1000 };
    const capped = mergeAgentSessionRegistry(many, { id: "newest" }, now + 1000, AGENT_SESSIONS_TTL_MS, 3);
    assert.deepEqual(Object.keys(capped.sessions).sort(), ["newest", "s0", "s1"]);

    // file write/read + custom file path via markAgentSession
    const file = join(dir, "proj", ".tg-agent", "agent-sessions.json");
    markAgentSession({ location: { directory: join(dir, "proj") } }, { notebookDir: ".tg-agent" }, { id: "ses_x", title: "X" }, dir, now);
    assert.match(readFileSync(file, "utf8"), /"ses_x"/);
    const readBack = readAgentSessionsFile(file);
    assert.equal(readBack.sessions.ses_x.title, "X");
    assert.ok(readBack.sessions.ses_x.updatedAt > 0);

    // corrupt file is tolerated by the writer (does not crash sessions_prompt) and overwritten cleanly
    writeFileSync(file, "{ broken", "utf8");
    markAgentSession({ location: { directory: join(dir, "proj") } }, { notebookDir: ".tg-agent" }, { id: "ses_y" }, dir, now + 10);
    const healed = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(Object.keys(healed.sessions), ["ses_y"]);
    assert.equal(readAgentSessionsFile(join(dir, "missing.json")).sessions && Object.keys(readAgentSessionsFile(join(dir, "missing.json")).sessions).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
