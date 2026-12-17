import { describe, expect, test } from "vitest";
import {
  buildMeshSnapshot,
  computeHeadlessSummary,
  formatDurationShort,
  formatHeadlessStatus,
  formatMeshTextReport,
  type CurrentSessionView,
} from "./mesh_snapshot.js";
import type { PeerInfo } from "../session/broker.js";
import type { DaemonInfo } from "../daemon/control_protocol.js";
import type { DelegationRecord } from "../session/delegations.js";

const baseSession: CurrentSessionView = {
  address: "C:\\repo@orch",
  name: "orch",
  cwd: "C:\\repo",
  role: "leader",
  model: "glm-5.4",
  provider: "zai",
  busy: false,
  relayState: "paired",
  relayUrl: "http://127.0.0.1:3000",
  attachedOwners: 1,
  sessionName: "local",
  isDaemon: false,
};

describe("buildMeshSnapshot", () => {
  test("merges local broker peers with supervisor transient daemons across Windows path casing", () => {
    const peers: PeerInfo[] = [
      { cwd: "C:\\repo", name: "orch", address: "C:\\repo@orch", kind: "interactive", busy: false },
      // Legacy peer without `kind`, matched by cwd to supervisor transient slot
      { cwd: "c:/work/wt-1/", name: "worker-1", address: "C:\\work\\wt-1@worker-1", busy: true },
      { cwd: "C:\\Users\\Me", name: "device", address: "C:\\Users\\Me@device", kind: "device", busy: false },
      { pc: "Phone", cwd: "/data/home", name: "device", address: "Phone:/data/home@device", kind: "device" },
    ];
    const daemons: DaemonInfo[] = [
      {
        id: "abcd1234",
        cwd: "C:\\Work\\wt-1",
        name: "transient",
        agent_name: "worker-1",
        transient: true,
        state: "running",
        pid: 4242,
        uptime_s: 125,
        restart_count: 0,
        busy: true,
        model: "anthropic/claude-opus-4-7",
      },
      {
        id: "device",
        cwd: "C:\\Users\\Me",
        name: "device",
        state: "running",
        pid: 1001,
        uptime_s: 3600,
        restart_count: 0,
        busy: false,
      },
    ];
    const delegations: DelegationRecord[] = [
      {
        id: "env-11112222",
        to: "C:\\work\\wt-1@worker-1",
        summary: "Implement feature X",
        status: "delivered",
        startedAt: 10_000,
        updatedAt: 10_100,
        replyCount: 0,
        source: "agent_send",
      },
    ];

    const snap = buildMeshSnapshot({
      now: 25_000,
      platform: "win32",
      session: baseSession,
      peers,
      daemons,
      supervisorOnline: true,
      delegations,
    });

    const worker = snap.nodes.find((n) => n.name === "worker-1");
    expect(worker).toMatchObject({
      kind: "headless",
      status: "busy",
      daemonId: "abcd1234",
      pid: 4242,
      uptimeS: 125,
      model: "anthropic/claude-opus-4-7",
      canShutdown: true,
      shutdownAction: "peer_control",
    });

    // Self & device cannot be shut down from dialog
    expect(snap.nodes.find((n) => n.isSelf)?.canShutdown).toBe(false);
    expect(snap.nodes.find((n) => n.scope === "local" && n.kind === "device")?.canShutdown).toBe(false);

    // Delivered delegation targeting a busy peer upgrades to effective status "running"
    expect(snap.delegations[0]).toMatchObject({
      status: "running",
      targetName: "worker-1",
      targetKind: "headless",
      elapsedMs: 15_000,
    });

    expect(snap.summary).toEqual({
      headlessTotal: 1,
      headlessBusy: 1,
      headlessStarting: 0,
      headlessIdle: 0,
      headlessError: 0,
      deviceError: 0,
      delegActive: 1,
      delegError: 0,
    });
  });

  test("never misattributes an explicit interactive terminal sharing a folder to a daemon", () => {
    const snap = buildMeshSnapshot({
      now: 1000,
      platform: "linux",
      session: { ...baseSession, address: "/proj@term", name: "term", cwd: "/proj" },
      peers: [
        { cwd: "/proj", name: "term", address: "/proj@term", kind: "interactive", busy: false },
      ],
      daemons: [
        { id: "d1", cwd: "/proj", name: "proj-daemon", state: "crashed", restart_count: 2 },
      ],
      supervisorOnline: true,
      delegations: [],
    });

    const term = snap.nodes.find((n) => n.address === "/proj@term");
    const daemon = snap.nodes.find((n) => n.daemonId === "d1");
    expect(term?.kind).toBe("interactive");
    expect(daemon).toMatchObject({
      kind: "daemon",
      status: "crashed",
      address: null,
      canShutdown: true,
      shutdownAction: "supervisor_stop",
    });
  });

  test("shows pending headless spawns as starting until matched or expired", () => {
    const pending = new Map([
      ["/wt@w1", { address: "/wt@w1", cwd: "/wt", name: "w1", model: "zai/glm-5.4", startedAt: 1000 }],
      ["/old@w2", { address: "/old@w2", cwd: "/old", name: "w2", startedAt: 1000 }],
    ]);
    const snap = buildMeshSnapshot({
      now: 5000,
      platform: "linux",
      session: baseSession,
      peers: [],
      daemons: [],
      supervisorOnline: true,
      pendingSpawns: new Map([["/wt@w1", pending.get("/wt@w1")!]]),
      delegations: [],
    });
    expect(snap.nodes).toHaveLength(1);
    expect(snap.nodes[0]).toMatchObject({ kind: "headless", status: "starting", name: "w1" });

    // Expired after 30s TTL
    const expiredSnap = buildMeshSnapshot({
      now: 40_000,
      platform: "linux",
      session: baseSession,
      peers: [],
      daemons: [],
      supervisorOnline: true,
      pendingSpawns: pending,
      delegations: [],
    });
    expect(expiredSnap.nodes).toHaveLength(0);
  });
});

describe("formatHeadlessStatus", () => {
  test("returns undefined when nothing headless/errored/delegated is active", () => {
    const empty = computeHeadlessSummary(
      [
        {
          key: "self",
          address: "/a@orch",
          name: "orch",
          cwd: "/a",
          scope: "local",
          kind: "interactive",
          status: "idle",
          isSelf: true,
          canShutdown: false,
        },
        {
          key: "dev",
          address: "/h@device",
          name: "device",
          cwd: "/h",
          scope: "local",
          kind: "device",
          status: "idle",
          isSelf: false,
          canShutdown: false,
        },
      ],
      [],
    );
    expect(formatHeadlessStatus(empty)).toBeUndefined();
  });

  test("formats single-state, mixed-state, delegation-only, and error badges cleanly", () => {
    expect(formatHeadlessStatus({
      headlessTotal: 1, headlessBusy: 1, headlessStarting: 0, headlessIdle: 0, headlessError: 0,
      deviceError: 0, delegActive: 0, delegError: 0,
    })).toEqual({ text: "🤖 1 headless (busy)", tone: "warning" });

    expect(formatHeadlessStatus({
      headlessTotal: 2, headlessBusy: 0, headlessStarting: 0, headlessIdle: 2, headlessError: 0,
      deviceError: 0, delegActive: 0, delegError: 0,
    })).toEqual({ text: "🤖 2 headless (idle)", tone: "accent" });

    expect(formatHeadlessStatus({
      headlessTotal: 2, headlessBusy: 1, headlessStarting: 0, headlessIdle: 1, headlessError: 0,
      deviceError: 0, delegActive: 1, delegError: 0,
    })).toEqual({ text: "🤖 2 headless (1 busy, 1 idle) · 1 deleg", tone: "warning" });

    expect(formatHeadlessStatus({
      headlessTotal: 1, headlessBusy: 0, headlessStarting: 0, headlessIdle: 0, headlessError: 1,
      deviceError: 0, delegActive: 0, delegError: 0,
    })).toEqual({ text: "🤖 1 headless (err)", tone: "error" });

    expect(formatHeadlessStatus({
      headlessTotal: 0, headlessBusy: 0, headlessStarting: 0, headlessIdle: 0, headlessError: 0,
      deviceError: 0, delegActive: 2, delegError: 0,
    })).toEqual({ text: "📨 2 deleg active", tone: "warning" });

    expect(formatHeadlessStatus({
      headlessTotal: 0, headlessBusy: 0, headlessStarting: 0, headlessIdle: 0, headlessError: 0,
      deviceError: 0, delegActive: 0, delegError: 1,
    })).toEqual({ text: "⚠ 1 deleg err", tone: "error" });

    expect(formatHeadlessStatus({
      headlessTotal: 0, headlessBusy: 0, headlessStarting: 0, headlessIdle: 0, headlessError: 0,
      deviceError: 1, delegActive: 0, delegError: 0,
    })).toEqual({ text: "⚠ device daemon err", tone: "error" });
  });
});

describe("formatDurationShort & formatMeshTextReport", () => {
  test("formats seconds, minutes, and hours cleanly", () => {
    expect(formatDurationShort(9_000)).toBe("9s");
    expect(formatDurationShort(120_000)).toBe("2m");
    expect(formatDurationShort(125_000)).toBe("2m 05s");
    expect(formatDurationShort(7_500_000)).toBe("2h 05m");
  });

  test("renders readable fallback report", () => {
    const snap = buildMeshSnapshot({
      now: 5000,
      session: baseSession,
      peers: [{ cwd: "C:\\repo", name: "orch", address: "C:\\repo@orch", kind: "interactive", busy: false }],
      daemons: [],
      supervisorOnline: true,
      delegations: [],
    });
    const text = formatMeshTextReport(snap);
    expect(text).toContain("Mesh & Headless Inspector");
    expect(text).toContain("C:\\repo@orch");
    expect(text).toContain("[leader]");
    expect(text).toContain("zai/glm-5.4");
  });
});
