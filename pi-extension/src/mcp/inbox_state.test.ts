import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MeshInbox,
  formatBodyPreview,
  readInboxHandoff,
  readUnreadInboxStates,
  removeInboxState,
  shouldSpareDeadInboxRecord,
  writeInboxState,
  writeInboxStateSafe,
  type InboxMessageLike,
} from "./inbox_state.js";

function sampleMsg(overrides: Partial<InboxMessageLike> = {}): InboxMessageLike {
  return {
    id: overrides.id ?? "msg-1",
    from: overrides.from ?? "/repo@pi",
    body: overrides.body ?? "hello",
    re: overrides.re ?? null,
    at: overrides.at ?? "2026-10-31T18:00:00.000Z",
  };
}

describe("inbox_state", () => {
  let tempHome = "";
  const prevHome = process.env["REMOTE_PI_HOME"];

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "remote-pi-inbox-test-"));
    process.env["REMOTE_PI_HOME"] = tempHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env["REMOTE_PI_HOME"];
    else process.env["REMOTE_PI_HOME"] = prevHome;
    try {
      rmSync(tempHome, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on Windows.
    }
  });

  test("writes unread state, matches workspace, tracks lastMessageId beyond 5 preview items, and clears when drained", () => {
    const cwd = join(tempHome, "workspace-a");
    const statePath = writeInboxState({
      cwd,
      name: "agy",
      address: `${cwd}@agy`,
      messages: [
        {
          id: "msg-1",
          from: `${cwd}@pi`,
          body: { task: "run tests" },
          re: null,
          at: "2026-10-31T18:00:00.000Z",
        },
      ],
    });

    expect(existsSync(statePath)).toBe(true);

    const matching = readUnreadInboxStates([cwd]);
    expect(matching).toHaveLength(1);
    expect(matching[0]?.unreadCount).toBe(1);
    expect(matching[0]?.lastMessageId).toBe("msg-1");
    expect(matching[0]?.address).toBe(`${cwd}@agy`);
    expect(matching[0]?.preview[0]?.from).toBe(`${cwd}@pi`);

    // 6 messages: preview is capped at 5, but lastMessageId reflects the 6th message ("msg-6")
    writeInboxState({
      cwd,
      name: "agy",
      address: `${cwd}@agy`,
      messages: [1, 2, 3, 4, 5, 6].map((n) => sampleMsg({ id: `msg-${n}` })),
    });
    const sixStates = readUnreadInboxStates([cwd]);
    expect(sixStates[0]?.preview).toHaveLength(5);
    expect(sixStates[0]?.lastMessageId).toBe("msg-6");

    const nonMatching = readUnreadInboxStates([join(tempHome, "other-workspace")]);
    expect(nonMatching).toHaveLength(0);

    // Draining inbox (empty messages) hides it from unread states and sets lastMessageId to null
    writeInboxState({
      cwd,
      name: "agy",
      address: `${cwd}@agy`,
      messages: [],
    });
    expect(readUnreadInboxStates([cwd])).toHaveLength(0);
    const drainedRaw = JSON.parse(readFileSync(statePath, "utf8")) as {
      lastMessageId: string | null;
    };
    expect(drainedRaw.lastMessageId).toBeNull();

    removeInboxState(statePath);
    expect(existsSync(statePath)).toBe(false);
  });

  test("parent and child workspaces do not match each other", () => {
    // Parent and child folders are distinct agents — a prefix match would leak
    // a child workspace's inbox into the parent's view (and vice versa).
    const parent = join(tempHome, "parent-ws");
    const child = join(parent, "child");
    writeInboxState({
      cwd: parent,
      name: "agy",
      address: `${parent}@agy`,
      messages: [sampleMsg({ id: "parent-msg" })],
    });
    writeInboxState({
      cwd: child,
      name: "agy",
      address: `${child}@agy`,
      messages: [sampleMsg({ id: "child-msg" })],
    });

    expect(readUnreadInboxStates([parent]).map((s) => s.cwd)).toEqual([parent]);
    expect(readUnreadInboxStates([child]).map((s) => s.cwd)).toEqual([child]);
    expect(readUnreadInboxStates([parent]).map((s) => s.unreadCount)).toEqual([1]);
    expect(readUnreadInboxStates([child]).map((s) => s.unreadCount)).toEqual([1]);
  });

  test("unlinks stale state files from dead PIDs once they are past the handover TTL", () => {
    const cwd = join(tempHome, "workspace-stale");
    const msg = {
      id: "msg-stale",
      from: `${cwd}@pi`,
      body: "hello",
      re: null,
      at: "2026-10-31T18:00:00.000Z",
    };
    const statePath = writeInboxState({
      cwd,
      name: "agy",
      address: `${cwd}@agy`,
      pid: 999_999_999,
      messages: [msg],
    });

    // Fresh and with pending messages: a restart handover in progress. The
    // dead-pid reader leaves the file alone and does not report it as live.
    expect(existsSync(statePath)).toBe(true);
    expect(readUnreadInboxStates([cwd])).toHaveLength(0);
    expect(existsSync(statePath)).toBe(true);

    // Past the TTL the same record is stale like any other dead record.
    const onDisk = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
    writeFileSync(statePath, JSON.stringify({ ...onDisk, updatedAt: Date.now() - 11 * 60_000 }), "utf8");
    expect(readUnreadInboxStates([cwd])).toHaveLength(0);
    expect(existsSync(statePath)).toBe(false);

    // Without pending messages nothing is spared, whatever its age.
    const emptyPath = writeInboxState({ cwd, name: "agy", address: `${cwd}@agy`, pid: 999_999_999, messages: [] });
    expect(readUnreadInboxStates([cwd])).toHaveLength(0);
    expect(existsSync(emptyPath)).toBe(false);
  });

  test("formatBodyPreview collapses whitespace and truncates long strings", () => {
    expect(formatBodyPreview("hello\n  world")).toBe("hello world");
    const long = "x".repeat(200);
    const preview = formatBodyPreview(long);
    expect(preview.length).toBe(120);
    expect(preview.endsWith("…")).toBe(true);
  });

  test("writeInboxState records the writer's parent PID for session ownership", () => {
    const cwd = join(tempHome, "workspace-ppid");
    const statePath = writeInboxState({
      cwd,
      name: "agy",
      address: `${cwd}@agy`,
      messages: [sampleMsg()],
    });
    const record = JSON.parse(readFileSync(statePath, "utf8")) as {
      ppid?: number;
    };
    expect(record.ppid).toBe(process.ppid);
  });

  test("writeInboxStateSafe returns null instead of throwing when the state dir is unwritable", () => {
    // Make `$REMOTE_PI_HOME/.pi` a plain file so mkdirSync cannot create it.
    writeFileSync(join(tempHome, ".pi"), "not a directory", "utf8");
    const res = writeInboxStateSafe({
      cwd: join(tempHome, "ws"),
      name: "agy",
      address: "ws@agy",
      messages: [],
    });
    expect(res).toBeNull();
  });

  describe("waitForMessage abort signal", () => {
    test("abort while pending removes the waiter so later messages reach get_messages", async () => {
      const inbox = new MeshInbox();
      const controller = new AbortController();

      const wait = inbox.waitForMessage({
        re: "req-1",
        timeoutMs: 5_000,
        signal: controller.signal,
      });
      controller.abort();

      const res = await wait;
      expect(res.status).toBe("aborted");

      // A message arriving after cancellation must NOT be eaten by the dead
      // waiter — it has to stay visible to get_messages and future waits.
      inbox.push(sampleMsg({ id: "late", re: "req-1" }));
      expect(inbox.count()).toBe(1);
      expect(inbox.drainAll().map((m) => m.id)).toEqual(["late"]);
    });

    test("abort after the waiter consumed a message requeues it", async () => {
      const inbox = new MeshInbox();
      const controller = new AbortController();

      const wait = inbox.waitForMessage({
        re: "req-2",
        timeoutMs: 5_000,
        signal: controller.signal,
      });
      inbox.push(sampleMsg({ id: "early", re: "req-2" }));

      const res = await wait;
      expect(res.status).toBe("received");

      // Client cancels between our resolution and the SDK sending the
      // response: the SDK discards the response, so the message must go back.
      controller.abort();
      expect(inbox.count()).toBe(1);
      expect(inbox.drainAll().map((m) => m.id)).toEqual(["early"]);
    });

    test("an already-aborted signal returns aborted without draining buffered messages", async () => {
      const inbox = new MeshInbox();
      const controller = new AbortController();
      inbox.push(sampleMsg({ id: "buffered", re: "req-3" }));
      controller.abort();

      const res = await inbox.waitForMessage({ re: "req-3", signal: controller.signal });
      expect(res.status).toBe("aborted");
      expect(inbox.count()).toBe(1);
    });

    // Plan/183 PR2 — urgent messages ($rp_interrupt: true) lead the inbox
    // while arrival order stays intact within each priority group.
    test("drainAll and waitForMessage return urgent messages before ordinary ones", async () => {
      const inbox = new MeshInbox();
      inbox.push(sampleMsg({ id: "ord-1", from: "peer-a", body: { text: "first ordinary" } }));
      inbox.push(sampleMsg({ id: "urg-1", from: "peer-b", body: { text: "urgent", $rp_interrupt: true } }));
      inbox.push(sampleMsg({ id: "ord-2", from: "peer-c", body: { text: "second ordinary" } }));

      expect(inbox.peekAll().map((m) => m.id)).toEqual(["urg-1", "ord-1", "ord-2"]);
      const drained = inbox.drainAll();
      expect(drained.map((m) => m.id)).toEqual(["urg-1", "ord-1", "ord-2"]);
      expect(inbox.count()).toBe(0);

      // Same stable ordering applies on waitForMessage across multiple urgent/ordinary queued messages.
      inbox.push(sampleMsg({ id: "ord-a", re: "t1", body: { text: "a" } }));
      inbox.push(sampleMsg({ id: "urg-a", re: "t1", body: { text: "b", $rp_interrupt: true } }));
      inbox.push(sampleMsg({ id: "ord-b", re: "t1", body: { text: "c" } }));
      inbox.push(sampleMsg({ id: "urg-b", re: "t1", body: { text: "d", $rp_interrupt: true } }));

      const waited = await inbox.waitForMessage({ re: "t1", timeoutMs: 500 });
      expect(waited.status).toBe("received");
      expect(waited.messages.map((m) => m.id)).toEqual(["urg-a", "urg-b", "ord-a", "ord-b"]);
      expect(inbox.count()).toBe(0);
    });
  });

  test("writeInboxState orders urgent preview first and marks urgent=true while keeping lastMessageId", () => {
    const cwd = join(tempHome, "proj");

    writeInboxState({
      cwd,
      name: "worker",
      address: `${cwd}@worker`,
      pid: process.pid,
      messages: [
        sampleMsg({ id: "ord-1", from: "peer-a", body: "routine update" }),
        sampleMsg({ id: "urg-1", from: "peer-b", body: { text: "stop now", $rp_interrupt: true } }),
        sampleMsg({ id: "ord-2", from: "peer-c", body: "later note" }),
      ],
    });

    const records = readUnreadInboxStates([cwd]);
    expect(records).toHaveLength(1);
    expect(records[0]!.lastMessageId).toBe("ord-2");
    expect(records[0]!.preview.map((p) => p.id)).toEqual(["urg-1", "ord-1", "ord-2"]);
    expect(records[0]!.preview[0]!.urgent).toBe(true);
    expect(records[0]!.preview[1]!.urgent).toBeUndefined();
  });

  test("waitForMessage orders urgent before ordinary within a from/re filter without dropping unmatched messages", async () => {
    const inbox = new MeshInbox();
    inbox.push(sampleMsg({ id: "other-peer", from: "peer-z", re: "t1", body: { text: "skip", $rp_interrupt: true } }));
    inbox.push(sampleMsg({ id: "ord-match-1", from: "peer-a", re: "t1", body: "first match" }));
    inbox.push(sampleMsg({ id: "other-re", from: "peer-a", re: "t2", body: "wrong thread" }));
    inbox.push(sampleMsg({ id: "urg-match", from: "peer-a", re: "t1", body: { text: "urgent match", $rp_interrupt: true } }));
    inbox.push(sampleMsg({ id: "ord-match-2", from: "peer-a", re: "t1", body: "second match" }));

    const res = await inbox.waitForMessage({ from: "peer-a", re: "t1", timeoutMs: 500 });
    expect(res.status).toBe("received");
    expect(res.messages.map((m) => m.id)).toEqual(["urg-match", "ord-match-1", "ord-match-2"]);

    // Non-matching messages stay in inbox and still preserve urgent-first ordering.
    expect(inbox.drainAll().map((m) => m.id)).toEqual(["other-peer", "other-re"]);
  });

  test("writeInboxState keeps an urgent message arriving after >5 ordinary ones at the front of preview", () => {
    const cwd = join(tempHome, "proj-many");
    const ordinary = [1, 2, 3, 4, 5, 6].map((n) =>
      sampleMsg({ id: `ord-${n}`, from: `peer-${n}`, body: `routine ${n}` }),
    );
    const lateUrgent = sampleMsg({
      id: "urg-7",
      from: "peer-boss",
      body: { text: "critical", $rp_interrupt: true },
    });

    writeInboxState({
      cwd,
      name: "worker",
      address: `${cwd}@worker`,
      pid: process.pid,
      messages: [...ordinary, lateUrgent],
    });

    const records = readUnreadInboxStates([cwd]);
    expect(records).toHaveLength(1);
    expect(records[0]!.unreadCount).toBe(7);
    expect(records[0]!.lastMessageId).toBe("urg-7");
    expect(records[0]!.preview).toHaveLength(5);
    expect(records[0]!.preview[0]!.id).toBe("urg-7");
    expect(records[0]!.preview[0]!.urgent).toBe(true);
    expect(records[0]!.preview.slice(1).map((p) => p.id)).toEqual(["ord-1", "ord-2", "ord-3", "ord-4"]);
  });

  test("the state file carries bounded pending messages and a wokenKey; readInboxHandoff reads them back without pruning", () => {
    const cwd = join(tempHome, "proj-handoff");
    const msgs = [
      sampleMsg({ id: "h-1", body: { task: "full body 1" } }),
      sampleMsg({ id: "h-2", re: "h-1", body: "full body 2" }),
    ];
    const statePath = writeInboxState({
      cwd,
      name: "grok",
      address: `${cwd}@grok`,
      pid: 424242, // a server that is already gone
      ppid: 777,
      messages: msgs,
      wokenKey: "cold:h-2:2",
    });

    // Pending keeps the bodies and the arrival order, unlike the capped preview.
    const onDisk = JSON.parse(readFileSync(statePath, "utf8")) as {
      pending: unknown[];
      wokenKey: string | null;
      preview: unknown[];
    };
    expect(onDisk.pending).toEqual(msgs);
    expect(onDisk.wokenKey).toBe("cold:h-2:2");

    // A dead writer is exactly the handover case: the file must survive the read.
    const handoff = readInboxHandoff(cwd, "grok");
    expect(handoff).toEqual({
      pid: 424242,
      ppid: 777,
      messages: msgs,
      updatedAt: expect.any(Number),
      wokenKey: "cold:h-2:2",
    });
    expect(existsSync(statePath)).toBe(true);

    // R1-1: the regular dead-PID reader spares a fresh record with pending
    // messages (it is a handover in progress) and does not report it as live.
    expect(readUnreadInboxStates([cwd])).toEqual([]);
    expect(existsSync(statePath)).toBe(true);

    // A drained record (no pending) is pruned on sight, as before.
    writeInboxState({ cwd, name: "grok", address: `${cwd}@grok`, pid: 424242, messages: [] });
    expect(readUnreadInboxStates([cwd])).toEqual([]);
    expect(existsSync(statePath)).toBe(false);
    expect(readInboxHandoff(cwd, "grok")).toBeNull();
  });

  test("R1-1: a dead writer's record with pending messages is spared only while younger than the handover TTL", () => {
    const cwd = join(tempHome, "proj-handoff-ttl");
    const statePath = writeInboxState({ cwd, name: "grok", address: `${cwd}@grok`, pid: 424242, messages: [sampleMsg()] });
    const now = Date.now();
    expect(shouldSpareDeadInboxRecord({ pending: [sampleMsg()], updatedAt: now - 9 * 60_000 }, now)).toBe(true);
    expect(shouldSpareDeadInboxRecord({ pending: [sampleMsg()], updatedAt: now - 10 * 60_000 }, now)).toBe(false);
    expect(shouldSpareDeadInboxRecord({ pending: [], updatedAt: now }, now)).toBe(false);
    expect(shouldSpareDeadInboxRecord({ pending: [sampleMsg()] }, now)).toBe(false);
    expect(shouldSpareDeadInboxRecord({ pending: [sampleMsg()], updatedAt: Number.NaN }, now)).toBe(false);

    // Past the TTL the regular reader prunes it like any other dead record.
    writeFileSync(
      statePath,
      JSON.stringify({ pid: 424242, ppid: 777, cwd, name: "grok", address: `${cwd}@grok`, unreadCount: 1, lastMessageId: "msg-1", updatedAt: now - 11 * 60_000, preview: [], pending: [sampleMsg()] }),
      "utf8",
    );
    expect(readUnreadInboxStates([cwd])).toEqual([]);
    expect(existsSync(statePath)).toBe(false);
  });

  test("R1-5: pending is capped at 20 entries and bodies over 2 KB become a resend note; preview and count stay whole", () => {
    const cwd = join(tempHome, "proj-handoff-cap");
    const many = Array.from({ length: 25 }, (_, i) => sampleMsg({ id: `m-${i + 1}`, body: `body ${i + 1}` }));
    const statePath = writeInboxState({ cwd, name: "grok", address: `${cwd}@grok`, messages: many });
    const onDisk = JSON.parse(readFileSync(statePath, "utf8")) as {
      pending: Array<{ id: string }>;
      unreadCount: number;
      lastMessageId: string;
    };
    expect(onDisk.unreadCount).toBe(25);
    expect(onDisk.lastMessageId).toBe("m-25");
    expect(onDisk.pending.map((m) => m.id)).toEqual(many.slice(0, 20).map((m) => m.id));

    const big = "x".repeat(2048);
    const huge = sampleMsg({ id: "huge", body: { text: big } }); // > 2 KB once serialized
    const exact = sampleMsg({ id: "exact", body: big.slice(0, 2048) }); // a 2 KB string body: kept as is
    const path2 = writeInboxState({ cwd, name: "cap", address: `${cwd}@cap`, messages: [huge, exact] });
    const kept = readInboxHandoff(cwd, "cap")!.messages;
    expect(kept[0]).toEqual({
      id: "huge",
      from: huge.from,
      re: null,
      at: huge.at,
      body: { $rp_handover_truncated: true, bytes: Buffer.byteLength(JSON.stringify(huge.body), "utf8"), note: expect.stringContaining("Ask the sender to resend") },
    });
    expect(kept[1]).toEqual(exact);
    // The in-memory inbox still hands the model the real body: only the disk copy is cut.
    const inbox = new MeshInbox();
    inbox.push(huge);
    expect(inbox.drainAll()[0]?.body).toEqual(huge.body);
  });

  test("MeshInbox.pending keeps arrival order while peekAll puts urgent messages first", () => {
    const inbox = new MeshInbox();
    inbox.push(sampleMsg({ id: "plain-1" }));
    inbox.push(sampleMsg({ id: "urgent-1", body: { text: "now", $rp_interrupt: true } }));
    inbox.push(sampleMsg({ id: "plain-2" }));
    expect(inbox.peekAll().map((m) => m.id)).toEqual(["urgent-1", "plain-1", "plain-2"]);
    expect(inbox.pending().map((m) => m.id)).toEqual(["plain-1", "urgent-1", "plain-2"]);
    // A copy: mutating it does not touch the queue.
    inbox.pending().length = 0;
    expect(inbox.count()).toBe(3);
  });

  test("readInboxHandoff drops malformed pending entries and reports missing ppid and wokenKey as null", () => {
    const cwd = join(tempHome, "proj-handoff-bad");
    const statePath = writeInboxState({ cwd, name: "grok", address: `${cwd}@grok`, pid: process.pid, messages: [] });
    expect(readInboxHandoff(cwd, "grok")).toEqual({ pid: process.pid, ppid: process.ppid, messages: [], updatedAt: expect.any(Number), wokenKey: null });

    writeFileSync(
      statePath,
      JSON.stringify({
        pid: process.pid,
        cwd,
        name: "grok",
        address: `${cwd}@grok`,
        unreadCount: 3,
        lastMessageId: "ok-2",
        updatedAt: 1_700_000_000_000,
        preview: [],
        wokenKey: 42,
        pending: [
          { id: "ok-1", from: "a@pi", re: null, at: "2027-01-01T12:00:00Z", body: { x: 1 } },
          { id: "", from: "a@pi", at: "2027-01-01T12:00:00Z", body: 1 },
          { id: "bad-re", from: "a@pi", re: 5, at: "2027-01-01T12:00:00Z", body: 1 },
          { id: "no-body", from: "a@pi", at: "2027-01-01T12:00:00Z" },
          "junk",
          { id: "ok-2", from: "b@pi", re: "ok-1", at: "2027-01-01T12:00:01Z", body: "two" },
        ],
      }),
      "utf8",
    );
    expect(readInboxHandoff(cwd, "grok")).toEqual({
      pid: process.pid,
      ppid: null,
      updatedAt: 1_700_000_000_000,
      wokenKey: null,
      messages: [
        { id: "ok-1", from: "a@pi", re: null, at: "2027-01-01T12:00:00Z", body: { x: 1 } },
        { id: "ok-2", from: "b@pi", re: "ok-1", at: "2027-01-01T12:00:01Z", body: "two" },
      ],
    });
  });
});
