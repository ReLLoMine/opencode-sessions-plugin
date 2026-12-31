import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DelegatedSessionWatcher,
  advanceWatchRecord,
  createWatchRecord,
  readWatchersFile,
} from "../src/watcher.ts";

test("watcher state: waits for busy then notifies once on idle with title/outcome", () => {
  const rec = createWatchRecord({
    targetID: "ses_target",
    initiatorID: "ses_pilot",
    title: "Worker",
    promptedAt: 10_000,
    timeoutMs: 60_000,
    baseline: { idle: 5_000, busy: 4_000, outcome: "succeeded", updated: 5_000 },
  });
  // Still the old idle before prompt -> no premature notification.
  let d = advanceWatchRecord(rec, { busy: 4_000, idle: 5_000, outcome: "succeeded" }, 11_000);
  assert.equal(d.action, "wait");

  // Target becomes busy -> sawBusy, wait.
  d = advanceWatchRecord(d.record, { busy: 12_000, idle: 5_000, outcome: "succeeded" }, 12_000);
  assert.equal(d.action, "wait");
  assert.equal(d.record.sawBusy, true);

  // Target becomes idle again -> one completion notification.
  d = advanceWatchRecord(
    d.record,
    { busy: 12_000, idle: 15_000, outcome: "succeeded", title: "Worker v2" },
    16_000,
  );
  assert.equal(d.action, "notify_idle");
  if (d.action !== "notify_idle") return;
  assert.equal(d.outcome, "succeeded");
  assert.match(d.message, /^\[sessions\] Делегированная сессия «Worker v2» \(ses_target\) завершила работу: outcome=succeeded\./);
  assert.match(d.message, /Проверь результат \(sessions_status\) и реши, что сообщить в чат\./);
  assert.equal(d.record.notified, true);
  assert.equal(d.record.phase, "done");

  // Same idle again -> dropped, no duplicate.
  const again = advanceWatchRecord(d.record, { busy: 12_000, idle: 15_000, outcome: "succeeded" }, 17_000);
  assert.equal(again.action, "drop");
  if (again.action === "drop") assert.equal(again.reason, "already_notified");
});

test("watcher state: already-idle target waits until a new idle/outcome appears (grace via timestamps)", () => {
  const rec = createWatchRecord({
    targetID: "ses_t",
    initiatorID: "ses_p",
    promptedAt: 20_000,
    timeoutMs: 60_000,
    baseline: { idle: 5_000, outcome: "succeeded", updated: 5_000 },
  });
  // Idle before start, unchanged -> keep waiting even after a short grace.
  let d = advanceWatchRecord(rec, { busy: 4_000, idle: 5_000, outcome: "succeeded", updated: 5_000 }, 21_000);
  assert.equal(d.action, "wait");
  d = advanceWatchRecord(d.record, { busy: 4_000, idle: 5_000, outcome: "succeeded", updated: 5_000 }, 40_000);
  assert.equal(d.action, "wait");

  // Missed busy poll, but new idle timestamp > promptedAt -> complete.
  const d2 = advanceWatchRecord(rec, { busy: 4_000, idle: 25_000, outcome: "succeeded", updated: 25_000 }, 41_000);
  assert.equal(d2.action, "notify_idle");

  // Outcome changed together with a different idle -> complete too.
  const rec2 = createWatchRecord({
    targetID: "ses_t2",
    initiatorID: "ses_p",
    promptedAt: 20_000,
    timeoutMs: 60_000,
    baseline: { idle: 5_000, outcome: "succeeded" },
  });
  const d3 = advanceWatchRecord(rec2, { busy: 4_000, idle: 9_000, outcome: "failed" }, 30_000);
  assert.equal(d3.action, "notify_idle");
  if (d3.action === "notify_idle") assert.equal(d3.outcome, "failed");
});

test("watcher state: timeout notifies once with 'не дождался завершения' (idle or still busy)", () => {
  const rec = createWatchRecord({
    targetID: "ses_slow",
    initiatorID: "ses_p",
    title: "Slow",
    promptedAt: 1_000,
    timeoutMs: 60_000,
    baseline: { idle: 500 },
  });
  const timeout = advanceWatchRecord(rec, { busy: 400, idle: 500, outcome: "succeeded" }, 61_000);
  assert.equal(timeout.action, "notify_timeout");
  if (timeout.action !== "notify_timeout") return;
  assert.match(timeout.message, /^\[sessions\] Не дождался завершения делегированной сессии «Slow» \(ses_slow\)/);
  const again = advanceWatchRecord(timeout.record, { busy: 400, idle: 500 }, 62_000);
  assert.equal(again.action, "drop");

  const busyRec = createWatchRecord({
    targetID: "ses_busy",
    initiatorID: "ses_p",
    promptedAt: 1_000,
    timeoutMs: 60_000,
  });
  const d = advanceWatchRecord(busyRec, { busy: 50_000, idle: 2_000 }, 61_000);
  assert.equal(d.action, "notify_timeout");
});

test("watcher state: self-delegation is never watched", () => {
  const rec = createWatchRecord({ targetID: "same", initiatorID: "same", promptedAt: 1_000 });
  const d = advanceWatchRecord(rec, { busy: 2_000, idle: 1_000 }, 2_000);
  assert.equal(d.action, "drop");
  if (d.action === "drop") assert.equal(d.reason, "self");
});

test("watcher manager: repeat prompt resets one record per target and notification is one-shot", async () => {
  const T = 1_700_000_000_000;
  const notifications: any[] = [];
  let now = T + 1_000;
  let state: any = { id: "t", title: "Task", time: { busy: T + 900, idle: T + 800 }, outcome: "succeeded" };
  const mgr = new DelegatedSessionWatcher({
    session: {
      get: async () => state,
      prompt: async (input) => {
        notifications.push(input);
        return {};
      },
    },
    now: () => now,
    timeoutMs: 60_000,
    intervalMs: 100_000,
  });
  try {
    assert.equal(mgr.schedule({ targetID: "same", initiatorID: "same", title: "Self" }), undefined);
    assert.equal(mgr.size, 0);

    const first = mgr.schedule({ targetID: "t", initiatorID: "pilot", title: "Task", baseline: { idle: T + 800 } });
    assert.ok(first);
    now = T + 2_000;
    state = { id: "t", title: "Task", time: { busy: T + 2_500, idle: T + 800 }, outcome: "succeeded" };
    await mgr.tick();
    assert.equal(mgr.get("t")?.sawBusy, true);

    // Re-delegating the same target resets the watcher (one record per target).
    now = T + 3_000;
    const reset = mgr.schedule({ targetID: "t", initiatorID: "pilot", title: "Task again", baseline: { idle: T + 800 } });
    assert.ok(reset);
    assert.equal(mgr.size, 1);
    assert.equal(reset!.promptedAt, T + 3_000);
    assert.equal(reset!.sawBusy, false);
    assert.equal(reset!.deadlineAt, T + 63_000);

    // The target finishes after the reset prompt -> one notification, no duplicates.
    now = T + 4_000;
    state = { id: "t", title: "Task again", time: { busy: T + 2_500, idle: T + 3_500 }, outcome: "succeeded" };
    await mgr.tick();
    assert.equal(mgr.size, 0);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].sessionID, "pilot");
    assert.match(notifications[0].text, /Делегированная сессия «Task again» \(t\) завершила работу: outcome=succeeded/);
    await mgr.tick();
    assert.equal(notifications.length, 1);
  } finally {
    mgr.dispose();
  }
});

test("watcher manager: persists waiting watchers and resumes them in a new instance", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-watchers-"));
  try {
    const T = 1_700_000_000_000;
    const file = join(dir, ".tg-agent", "session-watchers.json");
    const notifications: any[] = [];
    let now = T + 1_000;
    let state: any = { id: "t", title: "Task", time: { busy: T + 900, idle: T + 800 }, outcome: "succeeded" };
    const mk = () =>
      new DelegatedSessionWatcher({
        session: {
          get: async () => state,
          prompt: async (input) => {
            notifications.push(input);
            return {};
          },
        },
        now: () => now,
        persistFile: file,
        intervalMs: 100_000,
        timeoutMs: 60_000,
      });

    const mgr1 = mk();
    mgr1.schedule({ targetID: "t", initiatorID: "pilot", title: "Persisted", baseline: { idle: T + 800 } });
    assert.ok(existsSync(file));
    const data = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(data.version, 1);
    assert.equal(data.watchers.t.initiatorID, "pilot");
    assert.equal(readWatchersFile(file).t.title, "Persisted");
    mgr1.dispose();

    const mgr2 = mk();
    try {
      assert.equal(mgr2.resume(), 1);
      now = T + 2_000;
      state = { id: "t", title: "Task", time: { busy: T + 2_500, idle: T + 800 }, outcome: "succeeded" };
      await mgr2.tick();
      now = T + 3_000;
      state = { id: "t", title: "Task", time: { busy: T + 2_500, idle: T + 3_500 }, outcome: "succeeded" };
      await mgr2.tick();
      assert.equal(notifications.length, 1);
      assert.equal(mgr2.size, 0);
      const after = JSON.parse(readFileSync(file, "utf8"));
      assert.deepEqual(after.watchers, {});
    } finally {
      mgr2.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
