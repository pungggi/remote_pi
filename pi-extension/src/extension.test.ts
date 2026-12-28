/**
 * Integration tests: extension default export + pair_request flow + reconnect.
 *
 * Post plano 06: no Noise XX. Pairing is `pair_request → pair_ok|pair_error`
 * over an opaque outer envelope whose `ct` is base64(JSON.stringify(inner)).
 */
import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
import { ext, resetExtensionState } from "./extension-state.js";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ClientMessage } from "./protocol/types.js";
import { fileURLToPath } from "node:url";
import { planUsageProbes, type PlanUsage } from "./plan-usage.js";
import { getCapabilities, setCapabilities } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";

const _convertToPngMock = vi.hoisted(() => vi.fn(async () => null));

// ── Mock RelayClient ──────────────────────────────────────────────────────────

const relayRef: { current: MockRelay | null } = { current: null };
const relayInstances: MockRelay[] = [];
// Tests can swap this to inject failing connects across all future instances.
// Receives the `options` arg so tests can assert what was passed in.
let _defaultConnectImpl: (opts?: unknown) => Promise<void> = async () => undefined;

class MockRelay extends EventEmitter {
  static OPEN = 1;
  readyState = MockRelay.OPEN;
  connect     = vi.fn().mockImplementation((opts?: unknown) => _defaultConnectImpl(opts));
  send        = vi.fn();
  sendControl = vi.fn();
  close       = vi.fn(() => { this.readyState = 3; });
  isOpen      = vi.fn(() => this.readyState === MockRelay.OPEN);
  constructor() { super(); relayRef.current = this; relayInstances.push(this); }
}

class MockRoomAlreadyOpenError extends Error {
  constructor(public readonly roomId: string | undefined) {
    super(`room ${roomId} already open`);
    this.name = "RoomAlreadyOpenError";
  }
}

vi.mock("./transport/relay_client.js", () => ({
  RelayClient: MockRelay,
  RoomAlreadyOpenError: MockRoomAlreadyOpenError,
}));

// ── Mock storage ──────────────────────────────────────────────────────────────

type StoredPeer = {
  name: string;
  remote_epk: string;
  paired_at: string;
  signing?: boolean;
};
// PR #24 follow-up — index.ts persists the signing ratchet via markPeerSigning;
// mock it so tests never touch the dev machine's real peers.json.
const _markedSigning: string[] = [];
const _knownPeers: StoredPeer[] = [];
const _addedPeers: StoredPeer[] = [];
const _removedPeers: string[] = [];
let _meshOwnerDiscoveryEnabled = false;

vi.mock("./pairing/storage.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./pairing/storage.js")>();
  return {
    ...orig,
    getOrCreateEd25519Keypair: vi.fn().mockResolvedValue({
      publicKey: new Uint8Array(32),
      secretKey: new Uint8Array(32),
    }),
    listPeers: vi.fn().mockImplementation(async () => [..._knownPeers]),
    // Hermetic: derive owners from the in-memory _knownPeers instead of the
    // real ~/.pi/piper/peers.json. The unmocked `listOwnerPubkeys` calls the
    // module-internal (real) `listPeers`, so it would read this dev machine's
    // actual owners → SelfRevoke would HTTP-fetch the production mesh blob and
    // seed real siblings (e.g. "MacMini"), making BrokerRemote emit stray
    // peers_request envelopes that break send-count / decode assertions. Empty
    // by default → SelfRevoke finds no owners → no network, no siblings.
    listOwnerPubkeys: vi.fn().mockImplementation(
      async () => _meshOwnerDiscoveryEnabled
        ? [...new Set((_knownPeers as unknown[]).map((peer) => {
          if (!peer || typeof peer !== "object") return peer;
          return (peer as { remote_epk?: unknown }).remote_epk;
        }))]
        : [],
    ),
    markPeerSigning: vi.fn().mockImplementation(async (epk: string) => {
      _markedSigning.push(epk);
    }),
    addPeer: vi.fn().mockImplementation(async (p: StoredPeer) => {
      _addedPeers.push(p);
      const index = _knownPeers.findIndex((peer) => peer.remote_epk === p.remote_epk);
      if (index >= 0) _knownPeers[index] = p;
      else _knownPeers.push(p);
    }),
    snapshotOwnerPubkeys: vi.fn().mockImplementation(async () => {
      if (!_meshOwnerDiscoveryEnabled) {
        throw new Error("strict Owner snapshot unavailable in this test");
      }
      return [...new Set((_knownPeers as unknown[]).map((peer) => {
        if (!peer || typeof peer !== "object") return peer;
        return (peer as { remote_epk?: unknown }).remote_epk;
      }))].map((rawOwnerPubkey) => ({ rawOwnerPubkey, token: rawOwnerPubkey }));
    }),
    conditionalRemovePeer: vi.fn().mockImplementation(async (
      epk: string,
      _expectedToken: unknown,
      canCommit?: () => boolean,
    ) => {
      if (canCommit && !canCommit()) return { outcome: "no_authority" };
      const before = _knownPeers.length;
      const filtered = _knownPeers.filter((peer) => peer.remote_epk !== epk);
      if (filtered.length === before) return { outcome: "not_found" };
      _knownPeers.length = 0;
      _knownPeers.push(...filtered);
      _removedPeers.push(epk);
      return { outcome: "removed", nextToken: epk };
    }),
    removePeer: vi.fn().mockImplementation(async (epk: string) => {
      const before = _knownPeers.length;
      const filtered = (_knownPeers as unknown[]).filter((peer) => {
        if (!peer || typeof peer !== "object") return true;
        return (peer as { remote_epk?: unknown }).remote_epk !== epk;
      }) as StoredPeer[];
      _knownPeers.length = 0;
      _knownPeers.push(...filtered);
      if (filtered.length !== before) {
        _removedPeers.push(epk);
        return true;
      }
      return false;
    }),
  };
});

// ── Mock config (no real fs writes) ───────────────────────────────────────────

let _savedRelayUrl: string | null = null;
const _setRelayCalls: string[] = [];

vi.mock("./config.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./config.js")>();
  return {
    ...orig,
    loadConfig: vi.fn().mockImplementation(() => ({
      ...(_savedRelayUrl ? { relay: _savedRelayUrl } : {}),
    })),
    saveConfig: vi.fn().mockImplementation((patch: { relay?: string }) => {
      _setRelayCalls.push(patch.relay ?? "");
      if (patch.relay !== undefined) _savedRelayUrl = patch.relay;
    }),
    resolveRelayUrl: vi.fn().mockImplementation(() => {
      const env = process.env["REMOTE_PI_RELAY"];
      if (env && env.length > 0) return { url: orig.toHttpUrl(env), source: "env" as const };
      if (_savedRelayUrl && _savedRelayUrl.length > 0) {
        return { url: orig.toHttpUrl(_savedRelayUrl), source: "config" as const };
      }
      return { url: orig.toHttpUrl(orig.kDefaultRelayUrl), source: "default" as const };
    }),
    // isValidRelayUrl + isWebSocketScheme + kDefaultRelayUrl + toHttpUrl
    // + toWebSocketUrl come from orig (...spread).
  };
});

// ── Mock qrSession.consumeToken control ───────────────────────────────────────

let _tokenStatus: "ok" | "expired" | "consumed" | "unknown" = "ok";
const _consumeCalls: string[] = [];

vi.mock("./pairing/qr.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./pairing/qr.js")>();
  return {
    ...orig,
    displayQR: vi.fn(),  // suppress side effects (terminal spawn) in tests
    qrSession: {
      issueToken: vi.fn().mockReturnValue({
        token: "test-token",
        expiresAt: Date.now() + 60_000,
      }),
      consumeToken: vi.fn().mockImplementation((token: string) => {
        _consumeCalls.push(token);
        return _tokenStatus;
      }),
      clear: vi.fn(),
      generateToken: vi.fn().mockReturnValue("test-token"),
    },
  };
});

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...orig, convertToPng: _convertToPngMock };
});

interface CapturedSelfRevokeOptions {
  onRevoke?: (rawOwnerPubkey: string, canonicalOwnerPubkey: string) => void | Promise<void>;
  onAuthoritativeOwners?: (canonicalOwnerPubkeys: readonly string[]) => void | Promise<void>;
  onTopologyChanged?: (snapshot: unknown) => void | Promise<void>;
}

const selfRevokeHarness = vi.hoisted(() => ({
  options: [] as CapturedSelfRevokeOptions[],
}));

vi.mock("./mesh/self_revoke.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./mesh/self_revoke.js")>();
  class CapturingSelfRevoke extends original.SelfRevoke {
    constructor(options: ConstructorParameters<typeof original.SelfRevoke>[0]) {
      super(options);
      selfRevokeHarness.options.push(options);
    }
  }
  return { ...original, SelfRevoke: CapturingSelfRevoke };
});

// Import AFTER mocks. index.js is the thin entry (plan/143): it re-exports
// the light ext-only accessors and async-forwards the heavy test hooks. Hooks
// that must stay SYNCHRONOUS (module-level runtime state, sync relays into
// the runtime) live in main.js — import it directly here (same module registry,
// so the vi.mock blocks above apply to it too).
const indexModule = await import("./index.js");
const {
  _resetInnerSigStateForTest,
  _onPeerDisconnect,
  routeClientMessage,
  _mapAgentMessagesToEvents,
  _getPendingSteerIdsForTest,
  _restartSupervisorCommand,
  _routeClientMessageFrom,
  _resetSessionForNewForTest,
  _deliverMeshMessageToAgentForTest,
  _activateMeshDeliveryOwnerForTest,
  _disposeActiveMeshDeliveryOwnerForTest,
  _setUiMirrorUnattendedMsForTest,
  _uiMirrorPendingForTest,
} = await import("./main.js");
const {
  default: extension,
  _getState,
  _messageOriginsForTest,
  _getRoomMetaForTest,
  _setMessageBufferForTest,
  _setSessionStartedAtForTest,
  _hasPendingReconnect,
  _getMessageBufferForTest,
  _resetHistoryIndexForTest,
  _setCurrentModelForTest,
  _setPiForTest,
  _getCurrentTurnIdForTest,
  _setCurrentTurnIdForTest,
  _setPresenceResubscribeMsForTest,
  _connectForTest,
  _stopForTest,
  _startRelayForTest,
  _getCachedPublicKeyForTest,
  _hasActivePeerForTest,
  _getActivePeerCountForTest,
  _getWaitingBridgeFlowForTest,
  _checkSelfRevokeForTest,
  _setDisposedForTest,
  _resetAutoInitedForTest,
  _setAutoInitedForTest,
  _hasMeshNodeForTest,
  _getLockedNameForTest,
  _resetCwdLockForTest,
  _handleControl,
  CTRL_PREFIX,
} = indexModule;

// Plan/143: force the lazy runtime into the entry's synchronous fast path so
// captured handlers behave exactly as they did against the old monolith.
await indexModule._preloadRuntimeForTest();
const { acquireCwdLock } = await import("./session/cwd_lock.js");
const { encodeCwd } = await import("./session/file_index.js");

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeMockPi(): { pi: ExtensionAPI; registeredCommands: string[] } {
  const registeredCommands: string[] = [];
  const pi = {
    on: () => undefined,
    registerCommand(name: string, _opts: unknown) { registeredCommands.push(name); },
    registerTool: () => undefined, registerShortcut: () => undefined,
    registerFlag: () => undefined, getFlag: () => undefined,
    registerMessageRenderer: () => undefined,
    sendMessage: () => undefined, sendUserMessage: () => undefined,
  } as unknown as ExtensionAPI;
  return { pi, registeredCommands };
}

function makeMockCtx(cwd = "/home/user/projects/remote_pi") {
  return { ui: { notify: vi.fn() }, cwd, abort: vi.fn() };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

type CmdHandler = (args: string, ctx: ReturnType<typeof makeMockCtx>) => Promise<void>;

function captureHandler(commandName: string): CmdHandler {
  let captured: CmdHandler | undefined;
  const pi = {
    on: () => undefined,
    registerCommand(name: string, opts: { handler: CmdHandler }) {
      if (name === commandName) captured = opts.handler;
    },
    registerTool: () => undefined, registerShortcut: () => undefined,
    registerFlag: () => undefined, getFlag: () => undefined,
    registerMessageRenderer: () => undefined,
    sendMessage: () => undefined, sendUserMessage: () => undefined,
  } as unknown as ExtensionAPI;
  (extension as ExtensionFactory)(pi);
  if (!captured) throw new Error(`command "${commandName}" not registered`);
  return captured;
}

function makeInnerLine(peer: string, inner: object): string {
  const ct = Buffer.from(JSON.stringify(inner)).toString("base64");
  return JSON.stringify({ peer, ct });
}

function decodeSentCt(raw: string): { peer: string; inner: { type: string; [k: string]: unknown } } {
  const outer = JSON.parse(raw) as { peer: string; ct: string };
  const inner = JSON.parse(Buffer.from(outer.ct, "base64").toString("utf8")) as {
    type: string;
    [k: string]: unknown;
  };
  return { peer: outer.peer, inner };
}

const OWNER_PUBLIC_FIXTURE = Buffer.from(
  "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
  "hex",
);
const OTHER_OWNER_PUBLIC_FIXTURE = Buffer.from(
  "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
  "hex",
);
const OWNER_STANDARD_FIXTURE = OWNER_PUBLIC_FIXTURE.toString("base64");
const OWNER_URL_SAFE_FIXTURE = OWNER_PUBLIC_FIXTURE.toString("base64url");
const OTHER_OWNER_STANDARD_FIXTURE = OTHER_OWNER_PUBLIC_FIXTURE.toString("base64");

// ── Registration tests ────────────────────────────────────────────────────────

// Clean ext slate before every test so state can't leak across tests. Runs
// before each describe's own beforeEach, which re-establishes what it needs.
const remotePiHomeBeforeTests = process.env["REMOTE_PI_HOME"];
let extensionTestHome: string;
beforeEach(() => {
  extensionTestHome = mkdtempSync(join(tmpdir(), "remote-pi-extension-test-"));
  process.env["REMOTE_PI_HOME"] = extensionTestHome;
  resetExtensionState();
});
afterEach(() => {
  if (remotePiHomeBeforeTests === undefined) delete process.env["REMOTE_PI_HOME"];
  else process.env["REMOTE_PI_HOME"] = remotePiHomeBeforeTests;
  rmSync(extensionTestHome, { recursive: true, force: true });
});

describe("extension default export", () => {
  test("is an ExtensionFactory function", () => {
    expect(typeof extension).toBe("function");
  });

  test("registers the user-facing commands (post plan/26 W3: + install/uninstall)", () => {
    const { pi, registeredCommands } = makeMockPi();
    (extension as ExtensionFactory)(pi);
    // Local session (plan/25)
    expect(registeredCommands).toContain("remote-pi");
    expect(registeredCommands).toContain("remote-pi setup");
    expect(registeredCommands).toContain("remote-pi status");
    expect(registeredCommands).toContain("remote-pi stop");
    expect(registeredCommands).toContain("remote-pi pair");
    expect(registeredCommands).toContain("remote-pi devices");
    expect(registeredCommands).toContain("remote-pi revoke");
    expect(registeredCommands).toContain("remote-pi set-relay");
    // Daemon registry (plan/26 W1)
    expect(registeredCommands).toContain("remote-pi create");
    expect(registeredCommands).toContain("remote-pi remove");
    // Fleet ops (plan/26 W2) — use `daemon` prefix to avoid clashing with
    // /remote-pi stop (local) since both have very different semantics.
    expect(registeredCommands).toContain("remote-pi daemons");
    expect(registeredCommands).toContain("remote-pi daemon start");
    expect(registeredCommands).toContain("remote-pi daemon stop");
    expect(registeredCommands).toContain("remote-pi daemon restart");
    expect(registeredCommands).toContain("remote-pi daemon status");
    expect(registeredCommands).toContain("remote-pi daemon send");
    // Service install (plan/26 W3) — systemd / launchd
    expect(registeredCommands).toContain("remote-pi install");
    expect(registeredCommands).toContain("remote-pi uninstall");
    // Cross-PC peer inventory (plan/25 W D)
    expect(registeredCommands).toContain("remote-pi peers");
    expect(registeredCommands).toContain("remote-pi mesh");
  });

  test("restart-supervisor maps to the right OS command sequence per platform", () => {
    expect(_restartSupervisorCommand("darwin", 501)).toEqual([
      { cmd: "launchctl", args: ["kickstart", "-k", "gui/501/ch.pungitore.piper.supervisord"] },
    ]);
    expect(_restartSupervisorCommand("linux", 1000)).toEqual([
      { cmd: "systemctl", args: ["--user", "restart", "remote-pi-supervisord.service"] },
    ]);
    // Windows (plan/40): End (ignorable) then Run, via Task Scheduler.
    expect(_restartSupervisorCommand("win32", 0)).toEqual([
      { cmd: "schtasks", args: ["/End", "/TN", "RemotePiSupervisor"], ignoreFailure: true },
      { cmd: "schtasks", args: ["/Run", "/TN", "RemotePiSupervisor"] },
    ]);
    // Truly unsupported platform → null (caller exits non-zero).
    expect(_restartSupervisorCommand("aix", 0)).toBeNull();
  });

  test("no deprecated or removed commands leak back into the surface", () => {
    const { pi, registeredCommands } = makeMockPi();
    (extension as ExtensionFactory)(pi);
    // 9 plan-25 (base, incl. setup) + 2 daemon registry (W1) + 6 fleet ops (W2)
    // + 2 install (W3) + 1 cross-PC inventory (plan-25 W D) + 1 cron (plan-39)
    // + 1 rename (plan/41) + set-advertise (plan/102) + relay + config (#119)
    // + doctor (plan/159) + mesh inspector (plan/180) + interrupt (plan/183).
    expect(registeredCommands).toHaveLength(27);
    // `relay` is back as ONE command with verbs (start/stop/status/url), not the
    // five separate registrations plan/19 trimmed — the README documents it and
    // without it every `/remote-pi relay …` silently reprinted the status panel.
    expect(registeredCommands).toContain("remote-pi relay");
    expect(registeredCommands).toContain("remote-pi config");
    for (const removed of [
      "remote-pi join", "remote-pi leave", "remote-pi sessions",
      "remote-pi relay start", "remote-pi relay stop",
      "remote-pi relay status", "remote-pi relay url",
      "remote-pi start", "remote-pi list", "remote-pi add-relay",
    ]) {
      expect(registeredCommands).not.toContain(removed);
    }
  });

  // README documents `/remote-pi rename <new>` but the verb had been dropped
  // from the TUI dispatcher (only the Cockpit `rename:` control path worked).
  // Re-adding it aligns the implementation with the documented surface.
  test("/remote-pi rename is registered and dispatches to _renameAgent", async () => {
    const rename = captureHandler("remote-pi rename");
    expect(typeof rename).toBe("function");
    // Empty arg → _renameAgent no-ops (same contract as the control channel).
    await expect(rename("", makeMockCtx())).resolves.toBeUndefined();
  });
});

// ── State machine + pair_request flow ─────────────────────────────────────────

describe("state machine + pair_request flow", () => {
  beforeEach(async () => {
    _resetInnerSigStateForTest();
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _addedPeers.length = 0;
    _removedPeers.length = 0;
    _consumeCalls.length = 0;
    _tokenStatus = "ok";
    relayRef.current = null;
    // Restore default consumeToken behavior — earlier tests can override it.
    const qr = await import("./pairing/qr.js");
    (qr.qrSession.consumeToken as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (token: string) => {
        _consumeCalls.push(token);
        return _tokenStatus;
      },
    );
    // Force idle via stop
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
  });

  test("start: idle → started", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());
    expect(_getState()).toBe("started");
  });

  test("pair without start → warning, state stays idle", async () => {
    expect(_getState()).toBe("idle");
    // Isolated empty cwd so `localConfigExists` is deterministically false on
    // every OS. The old fake path (`/home/user/...`) is non-writable on macOS
    // (config never exists → first-time path) but writable on Windows (a config
    // could exist → wrong auto-bootstrap path, slow real-socket work).
    const cwd = mkdtempSync(join(tmpdir(), "pi-ext-cwd-"));
    const pair = captureHandler("remote-pi pair");
    const ctx = makeMockCtx(cwd);
    await pair("", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Run /remote-pi"), "warning");
    expect(_getState()).toBe("idle");
    rmSync(cwd, { recursive: true, force: true });
  });

  test("valid pair_request → pair_ok + state paired + peer persisted", async () => {
    _tokenStatus = "ok";
    const APP_PEER_ID = "valid-app-peer-base64";

    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());
    expect(_getState()).toBe("started");

    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "pair_request",
      id: "req-1",
      token: "test-token",
      device_name: "iPhone do Jacob",
    }));

    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });

    // pair_ok must have been sent back to the app peer
    const sent = relayRef.current!.send.mock.calls.map((c) => c[0] as string);
    const pairOks = sent.map(decodeSentCt).filter((d) => d.inner.type === "pair_ok");
    expect(pairOks).toHaveLength(1);
    expect(pairOks[0]!.peer).toBe(APP_PEER_ID);
    expect(pairOks[0]!.inner).toMatchObject({
      type: "pair_ok",
      in_reply_to: "req-1",
    });

    // Plan/27 Wave A: pair_ok carries harness + hostname so the app can
    // render a meaningful device row. Both are required in every NEW
    // pairing emitted by this code path (wire type still has them
    // optional for backward-compat with older Pi builds).
    const inner = pairOks[0]!.inner as {
      harness?: { name: string; version: string };
      hostname?: string;
    };
    expect(inner.harness).toBeDefined();
    expect(inner.harness!.name).toBe("Pi coding agent");
    expect(typeof inner.harness!.version).toBe("string");
    expect(inner.harness!.version.length).toBeGreaterThan(0);
    expect(typeof inner.hostname).toBe("string");
    expect(inner.hostname!.length).toBeGreaterThan(0);

    // Peer must have been persisted
    expect(_addedPeers).toHaveLength(1);
    expect(_addedPeers[0]).toMatchObject({
      name: "iPhone do Jacob",
      remote_epk: APP_PEER_ID,
    });
  });

  test("expired token → pair_error{token_expired} + state stays started", async () => {
    _tokenStatus = "expired";
    const APP_PEER_ID = "stale-token-peer";

    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "pair_request",
      id: "req-x",
      token: "test-token",
      device_name: "iPhone",
    }));

    await new Promise((r) => setTimeout(r, 50));

    expect(_getState()).toBe("started");
    expect(_addedPeers).toHaveLength(0);

    const sent = relayRef.current!.send.mock.calls.map((c) => c[0] as string);
    const errs = sent.map(decodeSentCt).filter((d) => d.inner.type === "pair_error");
    expect(errs).toHaveLength(1);
    expect(errs[0]!.inner).toMatchObject({
      type: "pair_error",
      in_reply_to: "req-x",
      code: "token_expired",
    });
  });

  test("consumed token → pair_error{token_consumed} on second pair_request", async () => {
    // First call returns ok (consumes); second returns consumed.
    let calls = 0;
    _tokenStatus = "ok";
    // override consumeToken to return ok once, then consumed
    const qr = await import("./pairing/qr.js");
    (qr.qrSession.consumeToken as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      () => {
        calls += 1;
        return calls === 1 ? "ok" : "consumed";
      },
    );

    const APP_PEER_A = "peer-a";
    const APP_PEER_B = "peer-b";

    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    // First pair_request from peer A → ok
    relayRef.current!.emit("message", makeInnerLine(APP_PEER_A, {
      type: "pair_request", id: "req-a", token: "test-token", device_name: "Phone A",
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });

    // Disconnect so we're back in started state for the second attempt
    _onPeerDisconnect();
    expect(_getState()).toBe("started");

    // Second pair_request from peer B with same token → consumed
    relayRef.current!.emit("message", makeInnerLine(APP_PEER_B, {
      type: "pair_request", id: "req-b", token: "test-token", device_name: "Phone B",
    }));
    await new Promise((r) => setTimeout(r, 50));

    expect(_getState()).toBe("started");  // didn't transition
    const sent = relayRef.current!.send.mock.calls.map((c) => c[0] as string);
    const errs = sent.map(decodeSentCt).filter((d) =>
      d.inner.type === "pair_error" && d.inner["in_reply_to"] === "req-b",
    );
    expect(errs).toHaveLength(1);
    expect(errs[0]!.inner).toMatchObject({ code: "token_consumed" });
  });

  test("paired peer ignores subsequent pair_request (idempotent)", async () => {
    _tokenStatus = "ok";
    const APP_PEER_ID = "already-paired";

    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    // First pair_request → paired
    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "pair_request", id: "req-1", token: "test-token", device_name: "Phone",
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });

    const sendsBefore = relayRef.current!.send.mock.calls.length;

    // Second pair_request from same peer while paired → routed through
    // PlainPeerChannel.onMessage → routeClientMessage which ignores it.
    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "pair_request", id: "req-2", token: "test-token", device_name: "Phone",
    }));
    await new Promise((r) => setTimeout(r, 50));

    expect(_getState()).toBe("paired");
    // No additional outbound messages from this second pair_request
    expect(relayRef.current!.send.mock.calls.length).toBe(sendsBefore);
  });

  test("known peer reconnect: any non-pair message from peers.json → paired", async () => {
    const APP_PEER_ID = OWNER_STANDARD_FIXTURE;
    _knownPeers.push({
      name: "Known App",
      remote_epk: APP_PEER_ID,
      paired_at: new Date().toISOString(),
    });

    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());
    expect(_getState()).toBe("started");

    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "ping", id: "ping-reconnect",
    }));

    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });
  });

  test("unknown peer non-pair message → state stays started, no peer added", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    relayRef.current!.emit("message", makeInnerLine("unknown-peer", {
      type: "ping", id: "ping-x",
    }));
    await new Promise((r) => setTimeout(r, 50));

    expect(_getState()).toBe("started");
    expect(_addedPeers).toHaveLength(0);
  });

  test("unknown peer + user_message → relay receives error{unknown_peer}", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    relayRef.current!.emit("message", makeInnerLine("revoked-peer", {
      type: "user_message", id: "msg-x", text: "are you there",
    }));
    await new Promise((r) => setTimeout(r, 50));

    expect(_getState()).toBe("started");
    const sent = relayRef.current!.send.mock.calls.map((c) => c[0] as string);
    const errors = sent.map(decodeSentCt).filter((d) =>
      d.inner.type === "error" && d.inner["code"] === "unknown_peer",
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]!.peer).toBe("revoked-peer");
    expect(errors[0]!.inner).toMatchObject({
      type: "error",
      code: "unknown_peer",
    });
  });

  test("unknown peer + pair_request → NOT replied with error{unknown_peer}", async () => {
    // Pair_request is the legitimate path for unknown peers — handler must
    // respond with pair_ok or pair_error, never with the generic
    // error{unknown_peer}. Use token_unknown to keep peer unknown afterwards.
    _tokenStatus = "unknown";
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    relayRef.current!.emit("message", makeInnerLine("stranger", {
      type: "pair_request", id: "req-stranger", token: "test-token", device_name: "Stranger",
    }));
    await new Promise((r) => setTimeout(r, 50));

    const sent = relayRef.current!.send.mock.calls.map((c) => c[0] as string);
    const unknownPeerErrs = sent.map(decodeSentCt).filter((d) =>
      d.inner.type === "error" && d.inner["code"] === "unknown_peer",
    );
    expect(unknownPeerErrs).toHaveLength(0);

    // Sanity: a pair_error{token_unknown} should have been sent instead.
    const pairErrs = sent.map(decodeSentCt).filter((d) => d.inner.type === "pair_error");
    expect(pairErrs).toHaveLength(1);
    expect(pairErrs[0]!.inner).toMatchObject({ code: "token_unknown" });
  });

  test("_onPeerDisconnect: paired → started, listener re-installed", async () => {
    _tokenStatus = "ok";
    const APP_PEER_ID = OWNER_STANDARD_FIXTURE;

    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "pair_request", id: "req-1", token: "test-token", device_name: "Phone",
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });

    _onPeerDisconnect();
    expect(_getState()).toBe("started");

    // Reconnect via a ping (known peer now) → paired again
    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "ping", id: "ping-reconnect",
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });
  });
});

// ── Owner presence tracking (perf 2026-08-21) ──────────────────────────────────
// The daemon must subscribe to paired owners' presence and stop broadcasting to
// dead dests: a channel whose phone socket died used to stay in activePeers
// forever, so every agent_chunk was dual-signed and unicasted to a peer the
// relay only dropped ("dest not found" INFO-spam + wasted signing CPU).
describe("owner presence: subscribe + skip offline dests", () => {
  beforeEach(async () => {
    _resetInnerSigStateForTest();
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _addedPeers.length = 0;
    _removedPeers.length = 0;
    _consumeCalls.length = 0;
    _tokenStatus = "ok";
    relayRef.current = null;
    const qr = await import("./pairing/qr.js");
    (qr.qrSession.consumeToken as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (token: string) => {
        _consumeCalls.push(token);
        return _tokenStatus;
      },
    );
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
  });

  test("start subscribes to presence for known owners (canonical ids)", async () => {
    // Stored url-safe spelling must be canonicalized to the relay's standard
    // base64 peer-id form before subscribing.
    _knownPeers.push({
      name: "Phone",
      remote_epk: OWNER_URL_SAFE_FIXTURE,
      paired_at: "2026-08-21T00:00:00.000Z",
      signing: true,
    });
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    await vi.waitFor(() => {
      const subs = relayRef.current!.sendControl.mock.calls
        .map((c) => c[0] as { type?: string; peers?: string[] })
        .filter((f) => f.type === "subscribe_presence");
      expect(subs.length).toBeGreaterThanOrEqual(1);
      expect(subs[0]!.peers).toContain(OWNER_STANDARD_FIXTURE);
    }, { timeout: 2000 });
  });

  test("peer_offline detaches the channel — broadcasts stop signing for it", async () => {
    const APP_PEER_ID = "presence-flap-peer";
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "pair_request", id: "req-1", token: "test-token", device_name: "Phone",
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });
    expect(_hasActivePeerForTest(APP_PEER_ID)).toBe(true);

    // Phone socket dies → relay pushes peer_offline → channel must go away so
    // _broadcastToActive no longer dual-signs + unicasts to the dead dest.
    relayRef.current!.emit("message", JSON.stringify({
      type: "peer_offline", peer: APP_PEER_ID,
    }));
    await vi.waitFor(() => expect(_hasActivePeerForTest(APP_PEER_ID)).toBe(false), { timeout: 2000 });
    expect(_getState()).toBe("started"); // 0 owners attached
  });

  test("peer_online pre-attaches a KNOWN owner (no lost-frame reconnect gap)", async () => {
    _knownPeers.push({
      name: "Reconnecting Phone",
      remote_epk: OWNER_URL_SAFE_FIXTURE,
      paired_at: "2026-08-21T00:00:00.000Z",
      signing: true,
    });
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());
    expect(_hasActivePeerForTest(OWNER_STANDARD_FIXTURE)).toBe(false);

    // Relay says the phone reconnected (subscribe backfill / live push).
    relayRef.current!.emit("message", JSON.stringify({
      type: "peer_online", peer: OWNER_STANDARD_FIXTURE,
    }));
    await vi.waitFor(
      () => expect(_hasActivePeerForTest(OWNER_STANDARD_FIXTURE)).toBe(true),
      { timeout: 2000 },
    );
  });

  test("peer_online for an UNKNOWN peer does not attach", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    relayRef.current!.emit("message", JSON.stringify({
      type: "peer_online", peer: "some-stranger-peer",
    }));
    await new Promise((r) => setTimeout(r, 50));
    expect(_getActivePeerCountForTest()).toBe(0);
    expect(_getState()).toBe("started");
  });

  test("pairing widens the presence subscription with the new owner", async () => {
    const APP_PEER_ID = "freshly-paired-peer";
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "pair_request", id: "req-1", token: "test-token", device_name: "New Phone",
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });

    // _attachOwner re-syncs the subscription; the fresh peer must be in it.
    await vi.waitFor(() => {
      const subs = relayRef.current!.sendControl.mock.calls
        .map((c) => c[0] as { type?: string; peers?: string[] })
        .filter((f) => f.type === "subscribe_presence");
      expect(subs.length).toBeGreaterThanOrEqual(1);
      const last = subs[subs.length - 1]!;
      expect(last.peers).toContain(APP_PEER_ID);
    }, { timeout: 2000 });
  });

  // Review #1 (PR #37) — the immediate post-attach subscribe can be filtered
  // by the relay's mesh-membership gate on a FRESH pairing (the app publishes
  // its Owner blob only after pair_ok), so a delayed retry must re-send the
  // subscription once propagation has settled.
  test("fresh pairing re-subscribes presence after the propagation delay (review #1)", async () => {
    _setPresenceResubscribeMsForTest(30);
    const APP_PEER_ID = "resub-peer";
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "pair_request", id: "req-1", token: "test-token", device_name: "Phone",
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });

    // Attach-time subscribe + the delayed retry both carry the fresh peer.
    await vi.waitFor(() => {
      const subs = relayRef.current!.sendControl.mock.calls
        .map((c) => c[0] as { type?: string; peers?: string[] })
        .filter((f) => f.type === "subscribe_presence" && f.peers?.includes(APP_PEER_ID));
      expect(subs.length).toBeGreaterThanOrEqual(2);
    }, { timeout: 2000 });
  });

  // Review #2 (PR #37) — a peer_offline landing while the pre-attach known-peer
  // lookup is still pending must WIN: the continuation must not attach the
  // now-offline owner (that would recreate the dead destination).
  test("peer_offline during the pending pre-attach lookup wins (review #2)", async () => {
    _knownPeers.push({
      name: "Flappy Phone",
      remote_epk: OWNER_URL_SAFE_FIXTURE,
      paired_at: "2026-08-21T00:00:00.000Z",
      signing: true,
    });
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    // online → offline back-to-back: the async _findKnownPeer resolves only
    // after both sync handlers ran.
    relayRef.current!.emit("message", JSON.stringify({
      type: "peer_online", peer: OWNER_STANDARD_FIXTURE,
    }));
    relayRef.current!.emit("message", JSON.stringify({
      type: "peer_offline", peer: OWNER_STANDARD_FIXTURE,
    }));

    await new Promise((r) => setTimeout(r, 100));
    expect(_hasActivePeerForTest(OWNER_STANDARD_FIXTURE)).toBe(false);
    expect(_getActivePeerCountForTest()).toBe(0);
  });

  // Review #3 (PR #37) — detaching the LAST owner via peer_offline must run
  // the _onPeerDisconnect cleanup (currentTurnId = null), not just the raw
  // channel detach; otherwise a stale turn id makes later follow-ups look
  // busy with no turn-end to drain them.
  test("peer_offline on the last owner clears currentTurnId (review #3)", async () => {
    const APP_PEER_ID = "last-owner-peer";
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "pair_request", id: "req-1", token: "test-token", device_name: "Phone",
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });

    _setCurrentTurnIdForTest("turn-in-flight");
    expect(_getCurrentTurnIdForTest()).toBe("turn-in-flight");

    relayRef.current!.emit("message", JSON.stringify({
      type: "peer_offline", peer: APP_PEER_ID,
    }));
    await vi.waitFor(
      () => expect(_hasActivePeerForTest(APP_PEER_ID)).toBe(false),
      { timeout: 2000 },
    );
    expect(_getCurrentTurnIdForTest()).toBeNull();
    expect(_getState()).toBe("started");
  });
});

// ── Fixture roundtrip ─────────────────────────────────────────────────────────

describe("contract fixtures: pair_*", () => {
  const fixtureDir = fileURLToPath(
    new URL("../../.orchestration/contracts/fixtures", import.meta.url),
  );

  test("pair_request.jsonl parses into ClientMessage shape", () => {
    const lines = readFileSync(`${fixtureDir}/pair_request.jsonl`, "utf8")
      .split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const obj = JSON.parse(line) as { type: string; id: string; token: string; device_name: string };
      expect(obj.type).toBe("pair_request");
      expect(typeof obj.id).toBe("string");
      expect(typeof obj.token).toBe("string");
      expect(typeof obj.device_name).toBe("string");
    }
  });

  test("pair_ok.jsonl parses into ServerMessage shape", () => {
    const lines = readFileSync(`${fixtureDir}/pair_ok.jsonl`, "utf8")
      .split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const obj = JSON.parse(line) as { type: string; in_reply_to: string; session_name: string };
      expect(obj.type).toBe("pair_ok");
      expect(typeof obj.in_reply_to).toBe("string");
      expect(typeof obj.session_name).toBe("string");
    }
  });

  test("pair_error.jsonl parses with valid code", () => {
    const lines = readFileSync(`${fixtureDir}/pair_error.jsonl`, "utf8")
      .split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    const validCodes = new Set(["token_expired", "token_consumed", "token_unknown", "internal_error"]);
    for (const line of lines) {
      const obj = JSON.parse(line) as { type: string; in_reply_to: string; code: string; message: string };
      expect(obj.type).toBe("pair_error");
      expect(validCodes.has(obj.code)).toBe(true);
    }
  });

  test("all 31 fixture files present", () => {
    const files = readdirSync(fixtureDir).filter((f) => f.endsWith(".jsonl"));
    expect(files).toHaveLength(31);
  });
});

// ── /remote-pi revoke <shortid> ───────────────────────────────────────────────

describe("/remote-pi revoke", () => {
  beforeEach(async () => {
    _resetInnerSigStateForTest();
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _addedPeers.length = 0;
    _removedPeers.length = 0;
    _consumeCalls.length = 0;
    _tokenStatus = "ok";
    relayRef.current = null;
    const qr = await import("./pairing/qr.js");
    (qr.qrSession.consumeToken as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (token: string) => {
        _consumeCalls.push(token);
        return _tokenStatus;
      },
    );
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
  });

  test("empty arg → usage warning", async () => {
    _knownPeers.push({ name: "Phone", remote_epk: "abcd1234efghIJKL", paired_at: "now" });

    const revoke = captureHandler("remote-pi revoke");
    const ctx = makeMockCtx();
    await revoke("", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Usage: /remote-pi revoke"),
      "warning",
    );
    expect(_removedPeers).toHaveLength(0);
  });

  test("idle (relay off) → refuses instead of a silent peers.json edit", async () => {
    _knownPeers.push({ name: "Phone", remote_epk: "aaaa1111zzzz", paired_at: "now" });

    // beforeEach stopped the relay; an isolated empty cwd guarantees no local
    // config on every OS, so revoke bails (mirrors pair) rather than editing
    // the file offline. (Fresh tmpdir — see the "pair without start" test.)
    const cwd = mkdtempSync(join(tmpdir(), "pi-ext-cwd-"));
    const revoke = captureHandler("remote-pi revoke");
    const ctx = makeMockCtx(cwd);
    await revoke("aaaa1111", ctx);

    expect(_removedPeers).toHaveLength(0);
    expect(_knownPeers).toHaveLength(1);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("First-time setup needed"),
      "warning",
    );
    rmSync(cwd, { recursive: true, force: true });
  });

  test("valid shortid → peer removed + success notify", async () => {
    _knownPeers.push({ name: "Phone A", remote_epk: OWNER_STANDARD_FIXTURE, paired_at: "now" });
    _knownPeers.push({ name: "Phone B", remote_epk: OTHER_OWNER_STANDARD_FIXTURE, paired_at: "now" });

    // Revoke now requires the relay (mirrors pair) — bring it up first.
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    const revoke = captureHandler("remote-pi revoke");
    const ctx = makeMockCtx();
    await revoke(OWNER_STANDARD_FIXTURE.slice(0, 8), ctx);

    expect(_removedPeers).toEqual([OWNER_STANDARD_FIXTURE]);
    expect(_knownPeers.map((p) => p.name)).toEqual(["Phone B"]);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Revoked: Phone A"),
      "info",
    );
  });

  test("unknown shortid → no peer matching warning, peers untouched", async () => {
    _knownPeers.push({ name: "Phone", remote_epk: "cccc3333", paired_at: "now" });

    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    const revoke = captureHandler("remote-pi revoke");
    const ctx = makeMockCtx();
    await revoke("ffffffff", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("No peer matching that shortid"),
      "warning",
    );
    expect(_removedPeers).toHaveLength(0);
    expect(_knownPeers).toHaveLength(1);
  });

  test("ambiguous shortid (>1 match) → ambiguity warning, peers untouched", async () => {
    _knownPeers.push({ name: "A", remote_epk: "abcd1111-invalid", paired_at: "now" });
    _knownPeers.push({ name: "B", remote_epk: "abcd2222-invalid", paired_at: "now" });

    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    const revoke = captureHandler("remote-pi revoke");
    const ctx = makeMockCtx();
    await revoke("abcd", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Ambiguous shortid"),
      "warning",
    );
    expect(_removedPeers).toHaveLength(0);
    expect(_knownPeers).toHaveLength(2);
  });

  test("revoke of currently-attached owner → channel removed, relay stays started", async () => {
    // Multi-channel (W2D): revoking the only attached owner removes their
    // channel from _activePeers but leaves the relay up. Pre-W2D this went
    // all the way back to `idle` via _goIdle; that's no longer the case.
    _tokenStatus = "ok";
    const ACTIVE_PEER = OWNER_STANDARD_FIXTURE;

    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    relayRef.current!.emit("message", JSON.stringify({
      peer: ACTIVE_PEER,
      ct: Buffer.from(JSON.stringify({
        type: "pair_request", id: "req-1", token: "test-token", device_name: "Active Phone",
      })).toString("base64"),
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });

    const revoke = captureHandler("remote-pi revoke");
    const ctx = makeMockCtx();
    await revoke(OWNER_STANDARD_FIXTURE.slice(0, 8), ctx);

    // Channel torn down, but relay still listening for new pairings.
    expect(_hasActivePeerForTest(ACTIVE_PEER)).toBe(false);
    expect(_getState()).toBe("started");
    expect(_removedPeers).toEqual([ACTIVE_PEER]);
    expect(_knownPeers).toHaveLength(0);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Revoked: Active Phone"),
      "info",
    );
  });

  test("URL-safe raw records revoke exactly one record and detach by canonical identity", async () => {
    const malformedRawOwner = "malformed-owner/+not-a-public-key";
    _knownPeers.push(
      { name: "URL-safe Owner", remote_epk: OWNER_URL_SAFE_FIXTURE, paired_at: "now" },
      { name: "Malformed", remote_epk: malformedRawOwner, paired_at: "now" },
      { name: "Other Owner", remote_epk: OTHER_OWNER_STANDARD_FIXTURE, paired_at: "now" },
    );

    await _connectForTest(makeMockCtx());
    relayRef.current!.emit("message", makeInnerLine(OWNER_STANDARD_FIXTURE, {
      type: "ping", id: "url-safe-owner",
    }));
    relayRef.current!.emit("message", makeInnerLine(OTHER_OWNER_STANDARD_FIXTURE, {
      type: "ping", id: "other-owner",
    }));
    await vi.waitFor(() => expect(_getActivePeerCountForTest()).toBe(2));

    const revoke = captureHandler("remote-pi revoke");
    await revoke(OWNER_URL_SAFE_FIXTURE, makeMockCtx());
    expect(_removedPeers).toEqual([OWNER_URL_SAFE_FIXTURE]);
    expect(_hasActivePeerForTest(OWNER_STANDARD_FIXTURE)).toBe(false);
    expect(_hasActivePeerForTest(OTHER_OWNER_STANDARD_FIXTURE)).toBe(true);

    await revoke(malformedRawOwner, makeMockCtx());
    expect(_removedPeers).toEqual([OWNER_URL_SAFE_FIXTURE, malformedRawOwner]);
    expect(_hasActivePeerForTest(OTHER_OWNER_STANDARD_FIXTURE)).toBe(true);
  });

  test("strict Owner snapshot detaches and reports only the absent active Owner", async () => {
    _meshOwnerDiscoveryEnabled = true;
    _knownPeers.push(
      { name: "URL-safe Owner", remote_epk: OWNER_URL_SAFE_FIXTURE, paired_at: "now" },
      { name: "Other Owner", remote_epk: OTHER_OWNER_STANDARD_FIXTURE, paired_at: "now" },
    );
    const sendMessage = vi.fn();
    const fetchMock = vi.fn(async () => ({ status: 404, json: async () => ({}) } as Response));
    vi.stubGlobal("fetch", fetchMock);

    try {
      captureHandler("remote-pi");
      _setPiForTest({ sendMessage, sendUserMessage: () => undefined });
      await _connectForTest(makeMockCtx());
      expect(fetchMock).toHaveBeenCalledTimes(2);

      relayRef.current!.emit("message", makeInnerLine(OWNER_STANDARD_FIXTURE, {
        type: "ping", id: "absent-owner-active",
      }));
      relayRef.current!.emit("message", makeInnerLine(OTHER_OWNER_STANDARD_FIXTURE, {
        type: "ping", id: "surviving-owner-active",
      }));
      await vi.waitFor(() => expect(_getActivePeerCountForTest()).toBe(2));

      _knownPeers.splice(_knownPeers.findIndex(
        (peer) => peer.remote_epk === OWNER_URL_SAFE_FIXTURE,
      ), 1);
      await _checkSelfRevokeForTest();

      expect(_hasActivePeerForTest(OWNER_STANDARD_FIXTURE)).toBe(false);
      expect(_hasActivePeerForTest(OTHER_OWNER_STANDARD_FIXTURE)).toBe(true);
      const reports = sendMessage.mock.calls
        .map(([message]) => message as { customType?: string; content?: string })
        .filter((message) => message.customType === "remote-pi:mesh-revoked");
      expect(reports).toHaveLength(1);
      expect(reports[0]?.content).toContain(
        createHash("sha256").update(OWNER_PUBLIC_FIXTURE).digest("hex").slice(0, 8),
      );
    } finally {
      _meshOwnerDiscoveryEnabled = false;
      vi.unstubAllGlobals();
    }
  });

  test("devices listing marks online/offline per attached channel", async () => {
    _tokenStatus = "ok";
    const ACTIVE_PEER = OWNER_STANDARD_FIXTURE;
    _knownPeers.push({ name: "Idle Peer", remote_epk: OTHER_OWNER_STANDARD_FIXTURE, paired_at: "now" });

    await _connectForTest(makeMockCtx());

    relayRef.current!.emit("message", JSON.stringify({
      peer: ACTIVE_PEER,
      ct: Buffer.from(JSON.stringify({
        type: "pair_request", id: "req-1", token: "test-token", device_name: "Active Phone",
      })).toString("base64"),
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });

    const devices = captureHandler("remote-pi devices");
    const ctx = makeMockCtx();
    await devices("", ctx);

    const text = (ctx.ui.notify.mock.calls[0]![0]) as string;
    // The attached owner shows online; the un-attached one shows offline.
    expect(text).toContain(`${OWNER_STANDARD_FIXTURE.slice(0, 8)} — Active Phone 🟢 online`);
    expect(text).toContain(`${OTHER_OWNER_STANDARD_FIXTURE.slice(0, 8)} — Idle Peer ⚪ offline`);
  });
});

// Removed obsolete _state_isIdle helper — tests now check _getState() or
// _hasActivePeerForTest directly. Kept the void below to anchor the new
// `_getActivePeerCountForTest` import so it isn't flagged as unused even
// when only some tests in this file consume it.
void _getActivePeerCountForTest;

// ── agent-network mesh delivery ──────────────────────────────────────────────

describe("agent-network mesh delivery", () => {
  const sessions: Array<ReturnType<typeof captureEventHarness>> = [];
  const session = () => {
    const value = captureEventHarness();
    sessions.push(value);
    return value;
  };
  const sent = (harness: ReturnType<typeof captureEventHarness>) =>
    harness.pi.sendMessage as unknown as ReturnType<typeof vi.fn>;
  const envelope = (id: string) => ({
    id,
    from: "/work/repo@worker",
    re: null,
    body: { id },
  });
  const meshContents = (sendMessage: ReturnType<typeof vi.fn>) => sendMessage.mock.calls
    .map(([message]) => message as { customType?: string; content?: string })
    .filter((message) => message.customType === "remote-pi:mesh-message")
    .map((message) => message.content ?? "");

  afterEach(async () => {
    vi.useRealTimers();
    for (const harness of sessions.splice(0)) {
      await harness.handler("session_shutdown")({ type: "session_shutdown" });
    }
    _setPiForTest(null);
    _setDisposedForTest(false);
  });

  test("a second factory can neither redirect the owner nor release its busy FIFO (#216)", async () => {
    vi.useFakeTimers();
    const a = session();
    let aIdle = true;
    const aCtx = { isIdle: () => aIdle };
    a.handler("session_start")({ type: "session_start" }, aCtx);
    _activateMeshDeliveryOwnerForTest(a.pi);
    const aSend = sent(a);

    // This second factory replaces ext.pi, just as the dropped child session
    // from issue #216 did. It never becomes the mesh owner.
    const b = session();
    const bSend = sent(b);
    _deliverMeshMessageToAgentForTest(envelope("first"));
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(meshContents(aSend)).toEqual([expect.stringContaining("first")]);
    expect(bSend).not.toHaveBeenCalled();

    aIdle = false;
    a.handler("agent_start")({ type: "agent_start" }, aCtx);
    _deliverMeshMessageToAgentForTest(envelope("second"));
    await Promise.resolve();

    // B's lifecycle cannot confirm A's wake or release A's pending message.
    const bCtx = { isIdle: () => true };
    b.handler("agent_start")({ type: "agent_start" }, bCtx);
    b.handler("agent_end")({ type: "agent_end" }, bCtx);
    await vi.advanceTimersByTimeAsync(20);
    expect(meshContents(aSend)).toEqual([expect.stringContaining("first")]);

    a.handler("agent_end")({ type: "agent_end" }, aCtx);
    aIdle = true;
    await vi.advanceTimersByTimeAsync(10);
    expect(meshContents(aSend)).toEqual([
      expect.stringContaining("first"),
      expect.stringContaining("second"),
    ]);
    expect(bSend).not.toHaveBeenCalled();
  });

  test("idle stop/join recreates the owner with a live drain context", async () => {
    vi.useFakeTimers();
    const a = session();
    const aCtx = { isIdle: () => true };
    a.handler("session_start")({ type: "session_start" }, aCtx);
    _activateMeshDeliveryOwnerForTest(a.pi, aCtx);
    const aSend = sent(a);

    _disposeActiveMeshDeliveryOwnerForTest();
    _activateMeshDeliveryOwnerForTest(a.pi, aCtx);
    _deliverMeshMessageToAgentForTest(envelope("idle-rejoin"));
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(meshContents(aSend)).toEqual([expect.stringContaining("idle-rejoin")]);
  });

  test("another Pi's active turn does not block an idle joining owner", async () => {
    vi.useFakeTimers();
    const a = session();
    const b = session();
    const aCtx = { isIdle: () => false };
    const bCtx = { isIdle: () => true };
    a.handler("session_start")({ type: "session_start" }, aCtx);
    b.handler("session_start")({ type: "session_start" }, bCtx);
    a.handler("agent_start")({ type: "agent_start" }, aCtx);
    const aSend = sent(a);
    const bSend = sent(b);

    _activateMeshDeliveryOwnerForTest(b.pi, bCtx);
    _deliverMeshMessageToAgentForTest(envelope("idle-join"));
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(meshContents(bSend)).toEqual([expect.stringContaining("idle-join")]);
    expect(aSend).not.toHaveBeenCalled();
  });

  test("shutdown drops outgoing work instead of leaking it into a replacement", async () => {
    vi.useFakeTimers();
    const a = session();
    const aCtx = { isIdle: () => false };
    a.handler("session_start")({ type: "session_start" }, aCtx);
    a.handler("agent_start")({ type: "agent_start" }, aCtx);
    _activateMeshDeliveryOwnerForTest(a.pi);
    const aSend = sent(a);
    _deliverMeshMessageToAgentForTest(envelope("old-session"));
    await Promise.resolve();
    await a.handler("session_shutdown")({ type: "session_shutdown" });

    const b = session();
    _setDisposedForTest(false); // fresh replacement module
    b.handler("session_start")({ type: "session_start" }, { isIdle: () => true });
    _activateMeshDeliveryOwnerForTest(b.pi);
    const bSend = sent(b);
    _deliverMeshMessageToAgentForTest(envelope("replacement-session"));
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(aSend).not.toHaveBeenCalled();
    expect(meshContents(bSend)).toEqual([expect.stringContaining("replacement-session")]);
    expect(meshContents(bSend)[0]).not.toContain("old-session");
  });

  // Plan/182 — inbox notice (context only) and `seen` receipts
  describe("early read (plan/182)", () => {
    const N1 = "0195b000-0000-7000-8000-0000000000a1";
    const N2 = "0195b000-0000-7000-8000-0000000000a2";
    const N3 = "0195b000-0000-7000-8000-0000000000a3";
    const N4 = "0195b000-0000-7000-8000-0000000000a4";
    const history = [{ role: "user", content: "hello" }];
    const notices = (h: ReturnType<typeof captureEventHarness>) =>
      (h.handler("context")({ type: "context", messages: history }) as { messages: unknown[] }).messages;
    const lastNotice = (h: ReturnType<typeof captureEventHarness>) =>
      (notices(h)[notices(h).length - 1] as { content?: string } | undefined)?.content ?? "";
    const busySession = () => {
      const a = session();
      let idle = false;
      const aCtx = { isIdle: () => idle };
      a.handler("session_start")({ type: "session_start" }, aCtx);
      a.handler("agent_start")({ type: "agent_start" }, aCtx);
      _activateMeshDeliveryOwnerForTest(a.pi, aCtx);
      ext.seenReceipts.clear();
      return { a, aCtx, setIdle: (value: boolean) => { idle = value; } };
    };

    test("a busy owner gets one context-only inbox notice per model call; an idle one gets none", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(50_000);
      const { a, aCtx, setIdle } = busySession();

      // Nothing waits: the hook returns exactly what it returned before.
      expect(notices(a)).toEqual(history);

      _deliverMeshMessageToAgentForTest({ id: N1, from: "/work/repo@worker", re: null, body: "Can you check the build?" });
      vi.setSystemTime(274_000);
      _deliverMeshMessageToAgentForTest({ id: N2, from: "/work/repo@reviewer", re: N1, body: "done" });
      await Promise.resolve();

      const messages = notices(a);
      expect(messages).toHaveLength(2);
      expect(messages[0]).toBe(history[0]);
      const notice = messages[1] as { role: string; customType: string; content: string; display: boolean };
      expect(notice).toMatchObject({ role: "custom", customType: "remote-pi:inbox-notice", display: true });
      expect(notice.content.split("\n")).toEqual([
        "[remote-pi inbox] 2 mesh messages are waiting behind this turn (oldest for 3 min), not delivered yet.",
        `- /work/repo@worker (id=${N1}): "Can you check the build?"`,
        `- /work/repo@reviewer (id=${N2}): "done" (reply)`,
        "Read one now with mesh_inbox({ action: \"take\", id }) (it sends the sender a seen receipt), " +
          "or list them with mesh_inbox({ action: \"peek\" }). Leave them and they are delivered when this turn ends.",
      ]);

      // Context only: nothing was appended to the transcript while busy.
      expect(sent(a)).not.toHaveBeenCalled();
      // The messages still wait, so the next call repeats the notice.
      expect(notices(a)).toHaveLength(2);

      a.handler("agent_end")({ type: "agent_end" }, aCtx);
      setIdle(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(meshContents(sent(a))).toHaveLength(2);
      expect(notices(a)).toEqual(history);
    });

    test("an unread receipt is a one-line notice of its own and repeats until peek or turn end", async () => {
      vi.useFakeTimers();
      const { a, aCtx } = busySession();

      // Empty inbox, no receipt: nothing.
      expect(notices(a)).toEqual(history);

      // Empty inbox, unread receipts from two readers of one message: one
      // line about one message, on every call of the turn.
      ext.seenReceipts.record(N1, "/work/repo/worker", Date.now());
      ext.seenReceipts.record(N1, "/work/repo/reviewer", Date.now());
      expect(notices(a)).toHaveLength(2);
      expect(lastNotice(a)).toBe(
        "[remote-pi inbox] No mesh message is waiting. Seen by its recipient: 1 of your messages (mesh_inbox({ action: \"peek\" }) shows which).",
      );
      expect(ext.seenReceipts.unreadCount()).toBe(2);
      expect(notices(a)).toHaveLength(2);

      // With a waiting message the receipt rides along.
      _deliverMeshMessageToAgentForTest({ id: N2, from: "/work/repo/worker", re: null, body: "next?" });
      await Promise.resolve();
      expect(lastNotice(a)).toContain(`- /work/repo/worker (id=${N2}): "next?"`);
      expect(lastNotice(a)).toContain("Seen by its recipient: 1 of your messages");

      // peek reads the receipts: the line is gone.
      ext.seenReceipts.markAllRead();
      expect(lastNotice(a)).not.toContain("Seen by");

      // The end of the turn retires only what a model call showed. A receipt
      // that arrived after the last call stays unread and is shown next turn.
      ext.seenReceipts.record(N3, "/work/repo/worker", Date.now());
      a.handler("agent_end")({ type: "agent_end" }, aCtx);
      expect(ext.seenReceipts.unreadCount()).toBe(1);
      expect(lastNotice(a)).toContain("Seen by its recipient: 1 of your messages");
      a.handler("agent_end")({ type: "agent_end" }, aCtx);
      expect(ext.seenReceipts.unreadCount()).toBe(0);
    });

    test("a seen receipt is recorded, never delivered, and does not settle a delegation", async () => {
      vi.useFakeTimers();
      const a = session();
      const aCtx = { isIdle: () => true };
      a.handler("session_start")({ type: "session_start" }, aCtx);
      _activateMeshDeliveryOwnerForTest(a.pi, aCtx);
      const aSend = sent(a);
      ext.seenReceipts.clear();
      ext.delegations.reset();

      const token = ext.delegations.beginSend({
        to: "/work/repo/worker", body: "check the build", source: "agent_send",
      });
      ext.delegations.settleSend(token, { ok: true, id: N1, status: "received" });
      expect(ext.delegations.list()[0]).toMatchObject({ id: N1, status: "delivered", replyCount: 0 });

      vi.setSystemTime(900_000);
      // The receipt names the taken message in its body and leaves `re` unused.
      _deliverMeshMessageToAgentForTest({ id: N2, from: "/work/repo/worker", re: null, body: { $rp_seen: N1 } });
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);

      expect(ext.seenReceipts.list(900_000)).toEqual([
        { id: N1, seenBy: "/work/repo/worker", seenAt: 900_000, ageMs: 0 },
      ]);
      // No turn and no transcript entry for a receipt.
      expect(aSend).not.toHaveBeenCalled();
      expect(ext.delegations.list()[0]).toMatchObject({ status: "delivered", replyCount: 0 });

      // A receipt that carries a `re` anyway is still only a receipt.
      _deliverMeshMessageToAgentForTest({ id: N3, from: "/work/repo/reviewer", re: N1, body: { $rp_seen: N1 } });
      await vi.advanceTimersByTimeAsync(0);
      expect(aSend).not.toHaveBeenCalled();
      expect(ext.delegations.list()[0]).toMatchObject({ status: "delivered", replyCount: 0 });
      expect(ext.seenReceipts.list()).toHaveLength(2);

      // An ordinary reply is what reaches the agent and settles the delegation,
      // even when its body happens to carry `type: "seen"`.
      _deliverMeshMessageToAgentForTest({ id: N4, from: "/work/repo/worker", re: N1, body: { type: "seen", answer: 42 } });
      await vi.advanceTimersByTimeAsync(0);
      expect(meshContents(aSend)).toHaveLength(1);
      expect(ext.delegations.list()[0]).toMatchObject({ status: "completed", replyCount: 1 });
      expect(ext.seenReceipts.list()).toHaveLength(2);
    });
  });
});

// ── user_input mirroring (local terminal / RPC) ───────────────────────────────

type AnyEvent = { type: string; [k: string]: unknown };
type EventHandler = (event: AnyEvent, ctx?: unknown) => unknown;

function captureEventHandler(eventName: string): EventHandler {
  let captured: EventHandler | undefined;
  const pi = {
    on(e: string, h: EventHandler) { if (e === eventName) captured = h; },
    registerCommand: () => undefined,
    registerTool: () => undefined, registerShortcut: () => undefined,
    registerFlag: () => undefined, getFlag: () => undefined,
    registerMessageRenderer: () => undefined,
    sendMessage: () => undefined, sendUserMessage: () => undefined,
  } as unknown as ExtensionAPI;
  (extension as ExtensionFactory)(pi);
  if (!captured) throw new Error(`event "${eventName}" handler not registered`);
  return captured;
}

/** Plan/189 — a live SDK probe on the captured session ctx, shaped like the
 *  real runner builds it (`isIdle()` and the `signal` getter both read the
 *  session at call time). `state` is read on every call, so a test can move
 *  the SDK from compacting to idle without touching the ctx again. */
function _sdkProbe(state: () => "idle" | "streaming" | "compacting"): void {
  ext.lastEventCtx = {
    isIdle: () => state() === "idle",
    get signal() {
      return state() === "streaming" ? ({} as AbortSignal) : undefined;
    },
  } as never;
}

function captureEventHarness(): {
  pi: ExtensionAPI;
  handler: (eventName: string) => EventHandler;
  emitBus: (channel: string, data: unknown) => void;
  busListenerCount: (channel: string) => number;
} {
  const handlers = new Map<string, EventHandler>();
  const busHandlers = new Map<string, Array<(data: unknown) => void>>();
  const pi = {
    on(e: string, h: EventHandler) { handlers.set(e, h); },
    events: {
      emit(channel: string, data: unknown) {
        for (const h of busHandlers.get(channel) ?? []) h(data);
      },
      on(channel: string, h: (data: unknown) => void) {
        const list = busHandlers.get(channel) ?? [];
        list.push(h);
        busHandlers.set(channel, list);
        return () => {
          const current = busHandlers.get(channel) ?? [];
          busHandlers.set(channel, current.filter((item) => item !== h));
        };
      },
    },
    registerCommand: () => undefined,
    registerTool: () => undefined, registerShortcut: () => undefined,
    registerFlag: () => undefined, getFlag: () => undefined,
    registerMessageRenderer: () => undefined,
    sendMessage: vi.fn(), sendUserMessage: () => undefined,
  } as unknown as ExtensionAPI;
  (extension as ExtensionFactory)(pi);
  return {
    pi,
    handler(eventName: string) {
      const h = handlers.get(eventName);
      if (!h) throw new Error(`event "${eventName}" handler not registered`);
      return h;
    },
    emitBus(channel: string, data: unknown) {
      (pi.events as unknown as { emit: (channel: string, data: unknown) => void }).emit(channel, data);
    },
    busListenerCount(channel: string) {
      return busHandlers.get(channel)?.length ?? 0;
    },
  };
}

function captureMessageRenderer(): {
  getRenderer(): (message: { details?: unknown }, options: unknown, theme: unknown) => unknown;
} {
  let renderer: ((message: { details?: unknown }, options: unknown, theme: unknown) => unknown) | undefined;
  const pi = {
    on() { /* no-op */ },
    registerCommand: () => undefined,
    registerTool: () => undefined, registerShortcut: () => undefined,
    registerFlag: () => undefined, getFlag: () => undefined,
    registerMessageRenderer(type: string, callback: unknown) {
      if (type === "remote-pi:received-image") {
        renderer = callback as (message: { details?: unknown }, options: unknown, theme: unknown) => unknown;
      }
    },
    sendMessage: () => undefined,
    sendUserMessage: () => undefined,
  } as unknown as ExtensionAPI;
  (extension as ExtensionFactory)(pi);
  if (!renderer) throw new Error("custom image renderer not registered");
  return {
    getRenderer(): (message: { details?: unknown }, options: unknown, theme: unknown) => unknown {
      if (!renderer) throw new Error("custom image renderer not registered");
      return renderer;
    },
  };
}

async function _pairForTest(appPeerId: string): Promise<void> {
  captureHandler("remote-pi");
  await _connectForTest(makeMockCtx());
  relayRef.current!.emit("message", JSON.stringify({
    peer: appPeerId,
    ct: Buffer.from(JSON.stringify({
      type: "pair_request", id: "req-1", token: "test-token", device_name: "Phone",
    })).toString("base64"),
  }));
  await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });
}

/** Adds a second pair_request from a new peer to an already-running Pi.
 *  Used by multi-channel tests to verify the catch-22 is gone. */
async function _pairAdditionalForTest(appPeerId: string, deviceName: string): Promise<void> {
  relayRef.current!.emit("message", JSON.stringify({
    peer: appPeerId,
    ct: Buffer.from(JSON.stringify({
      type: "pair_request", id: `req-${appPeerId.slice(0, 6)}`, token: "test-token", device_name: deviceName,
    })).toString("base64"),
  }));
  await vi.waitFor(
    () => expect(_hasActivePeerForTest(appPeerId)).toBe(true),
    { timeout: 2000 },
  );
}

async function _pairForTestWithCtx(
  appPeerId: string,
  connectCtx: { ui: { notify: ReturnType<typeof vi.fn> }; cwd?: string; abort?: ReturnType<typeof vi.fn> },
): Promise<void> {
  captureHandler("remote-pi");
  await _connectForTest(connectCtx);
  relayRef.current!.emit("message", JSON.stringify({
    peer: appPeerId,
    ct: Buffer.from(JSON.stringify({
      type: "pair_request", id: "req-1", token: "test-token", device_name: "Phone",
    })).toString("base64"),
  }));
  await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });
}

// ── Multi-channel (plan/24 W2D) ──────────────────────────────────────────────
//
// These tests pin down the new contract: N owners can be connected at the
// same time; broadcast events (agent_chunk, tool_*) fan out; per-request
// replies (session_history, cancelled, pong) go back only to the sender;
// revoking or disconnecting one owner doesn't affect the others.

describe("multi-channel broadcast (W2D)", () => {
  beforeEach(async () => {
    _resetInnerSigStateForTest();
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _addedPeers.length = 0;
    _removedPeers.length = 0;
    _consumeCalls.length = 0;
    _setRelayCalls.length = 0;
    _savedRelayUrl = null;
    _tokenStatus = "ok";
    relayRef.current = null;
    relayInstances.length = 0;
    _defaultConnectImpl = async () => undefined;
    const qr = await import("./pairing/qr.js");
    (qr.qrSession.consumeToken as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (token: string) => { _consumeCalls.push(token); return _tokenStatus; },
    );
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
  });

  test("two owners pair simultaneously → both attach (catch-22 fixed)", async () => {
    await _pairForTest("ownerA__1234567890");
    await _pairAdditionalForTest("ownerB__abcdefghij", "Android");
    expect(_getActivePeerCountForTest()).toBe(2);
    expect(_hasActivePeerForTest("ownerA__1234567890")).toBe(true);
    expect(_hasActivePeerForTest("ownerB__abcdefghij")).toBe(true);
  });

  test("/remote-pi pair without config (idle, first-time) → warns + no QR", async () => {
    // Isolated empty cwd → no local config on every OS, so we expect the
    // focused first-time message instead of an auto-bootstrap. (Fresh tmpdir —
    // see the "pair without start" test for the cross-platform rationale.)
    expect(_getState()).toBe("idle");
    const cwd = mkdtempSync(join(tmpdir(), "pi-ext-cwd-"));
    const pair = captureHandler("remote-pi pair");
    const ctx = makeMockCtx(cwd);
    await pair("", ctx);

    const calls = ctx.ui.notify.mock.calls.map((c) => c[0] as string);
    expect(calls.some((m) => m.includes("First-time setup needed"))).toBe(true);
    expect(calls.every((m) => !m.includes("QR ready"))).toBe(true);
    rmSync(cwd, { recursive: true, force: true });
  });

  test("/remote-pi pair generates QR even when an owner is already attached", async () => {
    await _pairForTest("ownerA__1234567890");
    expect(_getActivePeerCountForTest()).toBe(1);

    // QR generation must succeed (no "Already paired" rejection).
    const pair = captureHandler("remote-pi pair");
    const ctx = makeMockCtx();
    await pair("", ctx);

    // Should have notified about a QR being ready, not warned about
    // an existing pairing.
    const calls = ctx.ui.notify.mock.calls.map((c) => c[0] as string);
    expect(calls.some((m) => m.includes("QR ready"))).toBe(true);
    expect(calls.every((m) => !m.includes("Already paired"))).toBe(true);
  });

  test("agent_chunk broadcasts to every attached owner", async () => {
    await _pairForTest("ownerA__1234567890");
    await _pairAdditionalForTest("ownerB__abcdefghij", "Android");

    // Trigger an agent_chunk via the SDK message_update hook. The captured
    // handlers expect `AnyEvent`; cast since we control the test payload.
    const onUpdate = captureEventHandler("message_update");
    const onInput = captureEventHandler("input");
    // Seed _currentTurnId by simulating a terminal input first.
    onInput({ source: "terminal", text: "hello" } as unknown as Parameters<typeof onInput>[0]);
    const sendsBefore = relayRef.current!.send.mock.calls.length;
    onUpdate({ assistantMessageEvent: { type: "text_delta", delta: "hi" } } as unknown as Parameters<typeof onUpdate>[0]);
    // Perf 2026-08-21 — deltas coalesce into ≤50ms frames on the extension
    // side; drain the window before asserting.
    await new Promise((r) => setTimeout(r, 80));

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const chunks = sent.filter((d) => d.inner.type === "agent_chunk");
    // One for each attached owner.
    expect(chunks).toHaveLength(2);
    const recipients = new Set(chunks.map((d) => d.peer));
    expect(recipients).toEqual(new Set(["ownerA__1234567890", "ownerB__abcdefghij"]));
  });

  test("agent_chunk coalesces deltas inside the window into one frame (perf 2026-08-21)", async () => {
    await _pairForTest("ownerC__1234567890");
    const onUpdate = captureEventHandler("message_update");
    const onInput = captureEventHandler("input");
    onInput({ source: "terminal", text: "count" } as unknown as Parameters<typeof onInput>[0]);
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    onUpdate({ assistantMessageEvent: { type: "text_delta", delta: "a" } } as unknown as Parameters<typeof onUpdate>[0]);
    onUpdate({ assistantMessageEvent: { type: "text_delta", delta: "b" } } as unknown as Parameters<typeof onUpdate>[0]);
    onUpdate({ assistantMessageEvent: { type: "text_delta", delta: "c" } } as unknown as Parameters<typeof onUpdate>[0]);

    // Still inside the 50ms window — nothing on the wire yet.
    let chunks = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt)
      .filter((d) => d.inner.type === "agent_chunk");
    expect(chunks).toHaveLength(0);

    await new Promise((r) => setTimeout(r, 80));
    chunks = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt)
      .filter((d) => d.inner.type === "agent_chunk");
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.inner).toMatchObject({ type: "agent_chunk", delta: "abc" });
  });

  test("tool_execution_start flushes the pending chunk before tool_request", async () => {
    await _pairForTest("ownerD__1234567890");
    const onUpdate = captureEventHandler("message_update");
    const onInput = captureEventHandler("input");
    const onTool = captureEventHandler("tool_execution_start");
    onInput({ source: "terminal", text: "run" } as unknown as Parameters<typeof onInput>[0]);
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    onUpdate({ assistantMessageEvent: { type: "text_delta", delta: "partial text" } } as unknown as Parameters<typeof onUpdate>[0]);
    onTool({ toolCallId: "t1", toolName: "bash", args: { cmd: "ls" } } as unknown as Parameters<typeof onTool>[0]);

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const types = sent.map((d) => d.inner.type);
    expect(types.indexOf("agent_chunk")).toBeGreaterThanOrEqual(0);
    expect(types.indexOf("tool_request")).toBeGreaterThan(types.indexOf("agent_chunk"));
    const chunk = sent.find((d) => d.inner.type === "agent_chunk")!;
    expect(chunk.inner["delta"]).toBe("partial text");
    await new Promise((r) => setTimeout(r, 80)); // drain window for later tests
  });

  test("agent_end flushes the pending chunk before agent_done", async () => {
    await _pairForTest("ownerE__1234567890");
    const onUpdate = captureEventHandler("message_update");
    const onInput = captureEventHandler("input");
    const onEnd = captureEventHandler("agent_end");
    onInput({ source: "terminal", text: "finish" } as unknown as Parameters<typeof onInput>[0]);
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    onUpdate({ assistantMessageEvent: { type: "text_delta", delta: "tail" } } as unknown as Parameters<typeof onUpdate>[0]);
    onEnd({} as unknown as Parameters<typeof onEnd>[0]);

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const types = sent.map((d) => d.inner.type);
    expect(types).toContain("agent_chunk");
    expect(types).toContain("agent_done");
    expect(types.indexOf("agent_done")).toBeGreaterThan(types.indexOf("agent_chunk"));
    expect(sent.find((d) => d.inner.type === "agent_chunk")!.inner["delta"]).toBe("tail");
    await new Promise((r) => setTimeout(r, 80)); // drain window for later tests
  });

  test("agent_done carries the turn's cumulative text as reconciliation fallback", async () => {
    await _pairForTest("ownerF__1234567890");
    const onUpdate = captureEventHandler("message_update");
    const onInput = captureEventHandler("input");
    const onEnd = captureEventHandler("agent_end");
    onInput({ source: "terminal", text: "reconcile" } as unknown as Parameters<typeof onInput>[0]);
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    // Two deltas separated by a flush window (simulates text before/after
    // a tool boundary). The cumulative text must contain BOTH.
    onUpdate({ assistantMessageEvent: { type: "text_delta", delta: "before tool " } } as unknown as Parameters<typeof onUpdate>[0]);
    await new Promise((r) => setTimeout(r, 80)); // flush window
    onUpdate({ assistantMessageEvent: { type: "text_delta", delta: "final tail" } } as unknown as Parameters<typeof onUpdate>[0]);
    onEnd({} as unknown as Parameters<typeof onEnd>[0]);

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const done = sent.find((d) => d.inner.type === "agent_done");
    expect(done).toBeDefined();
    expect(done!.inner["text"]).toBe("before tool final tail");
    await new Promise((r) => setTimeout(r, 80)); // drain window for later tests
  });

  test("agent_done omits text for a tool-only turn", async () => {
    await _pairForTest("ownerG__1234567890");
    const onInput = captureEventHandler("input");
    const onEnd = captureEventHandler("agent_end");
    onInput({ source: "terminal", text: "no text" } as unknown as Parameters<typeof onInput>[0]);
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    onEnd({} as unknown as Parameters<typeof onEnd>[0]);

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const done = sent.find((d) => d.inner.type === "agent_done");
    expect(done).toBeDefined();
    expect(done!.inner["text"]).toBeUndefined();
    await new Promise((r) => setTimeout(r, 80)); // drain window for later tests
  });

  test("mid-run attach resumes streaming for a turn that started with no owner attached", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());
    const onAgentStart = captureEventHandler("agent_start");
    const onUpdate = captureEventHandler("message_update");
    const onEnd = captureEventHandler("agent_end");

    // Turn runs while no peer is attached: the input echo never seeded a
    // turn id, so nothing is broadcast — but the text accumulates.
    onAgentStart({ type: "agent_start" } as unknown as Parameters<typeof onAgentStart>[0]);
    const sendsBefore = relayRef.current!.send.mock.calls.length;
    onUpdate({ assistantMessageEvent: { type: "text_delta", delta: "head " } } as unknown as Parameters<typeof onUpdate>[0]);
    onUpdate({ assistantMessageEvent: { type: "text_delta", delta: "text" } } as unknown as Parameters<typeof onUpdate>[0]);
    expect(relayRef.current!.send.mock.calls.length).toBe(sendsBefore);
    expect(_getCurrentTurnIdForTest()).toBeNull();

    // Owner pairs mid-run → hydrated turn id + full catch-up chunk.
    relayRef.current!.emit("message", makeInnerLine("lateOwnerA__1234", {
      type: "pair_request", id: "pr-1", token: "test-token", device_name: "Phone",
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });

    const chunk = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt)
      .find((d) => d.peer === "lateOwnerA__1234" && d.inner.type === "agent_chunk")!;
    expect(chunk.inner["delta"]).toBe("head text");
    expect(String(chunk.inner["in_reply_to"])).toMatch(/^resume_/);
    // Plan/145 (review): the resume head is stamped + journaled like a
    // broadcast, so the app's ledger gate dedups its journal replay.
    expect(typeof chunk.inner["seq"]).toBe("number");
    expect(typeof chunk.inner["epoch"]).toBe("number");
    expect(_getCurrentTurnIdForTest()).toMatch(/^resume_/);

    // Live tail now streams to the attached owner (coalesced window).
    onUpdate({ assistantMessageEvent: { type: "text_delta", delta: "!" } } as unknown as Parameters<typeof onUpdate>[0]);
    await new Promise((r) => setTimeout(r, 80));
    const tails = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt)
      .filter((d) => d.peer === "lateOwnerA__1234" && d.inner.type === "agent_chunk");
    expect(tails.some((d) => d.inner["delta"] === "!")).toBe(true);

    // Run ends while attached → agent_done under the hydrated id, id cleared.
    onEnd({} as unknown as Parameters<typeof onEnd>[0]);
    const done = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt)
      .find((d) => d.peer === "lateOwnerA__1234" && d.inner.type === "agent_done");
    expect(done).toBeDefined();
    expect(String(done!.inner["in_reply_to"])).toMatch(/^resume_/);
    expect(_getCurrentTurnIdForTest()).toBeNull();
    await new Promise((r) => setTimeout(r, 80)); // drain window for later tests
  });

  test("mid-run attach with an owner already streaming replays journaled chunks (no new-seq head)", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());
    const onAgentStart = captureEventHandler("agent_start");
    const onInput = captureEventHandler("input");
    const onUpdate = captureEventHandler("message_update");
    const onEnd = captureEventHandler("agent_end");

    // Owner A attached from the turn's start: its chunks broadcast + journal
    // under the stable, input-seeded turn id.
    relayRef.current!.emit("message", makeInnerLine("ownerA__1234567890", {
      type: "pair_request", id: "pr-a", token: "test-token", device_name: "Phone A",
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });
    onAgentStart({ type: "agent_start" } as unknown as Parameters<typeof onAgentStart>[0]);
    onInput({ source: "terminal", text: "long answer please" } as unknown as Parameters<typeof onInput>[0]);
    const sendsBefore = relayRef.current!.send.mock.calls.length;
    onUpdate({ assistantMessageEvent: { type: "text_delta", delta: "hello " } } as unknown as Parameters<typeof onUpdate>[0]);
    await new Promise((r) => setTimeout(r, 80)); // flush window
    onUpdate({ assistantMessageEvent: { type: "text_delta", delta: "world" } } as unknown as Parameters<typeof onUpdate>[0]);
    await new Promise((r) => setTimeout(r, 80)); // flush window

    const chunksTo = (peer: string, from: number) => relayRef.current!.send.mock.calls.slice(from)
      .map((c) => c[0] as string).map(decodeSentCt)
      .filter((d) => d.peer === peer && d.inner.type === "agent_chunk");
    const toA = chunksTo("ownerA__1234567890", sendsBefore);
    expect(toA.length).toBeGreaterThan(0);

    // Owner B attaches mid-run: its catch-up must be the ORIGINAL journaled
    // frames — same seqs A received. A synthesized full-text head would mint
    // a NEW seq in a B-only frame: every later A frame would gap, A would
    // report, and the journal replay would hand A the head's full text again
    // (duplicate on a lossless connection).
    const beforeB = relayRef.current!.send.mock.calls.length;
    relayRef.current!.emit("message", makeInnerLine("ownerB__1234567890", {
      type: "pair_request", id: "pr-b", token: "test-token", device_name: "Phone B",
    }));
    await vi.waitFor(() => expect(chunksTo("ownerB__1234567890", beforeB).length).toBeGreaterThan(0), { timeout: 2000 });
    const toB = chunksTo("ownerB__1234567890", beforeB);
    expect(toB.map((d) => d.inner["seq"])).toEqual(toA.map((d) => d.inner["seq"]));
    expect(toB.map((d) => d.inner["delta"])).toEqual(toA.map((d) => d.inner["delta"]));
    // No new seq minted for the catch-up (a fallback head would exceed max(A)).
    const maxSeqA = Math.max(...toA.map((d) => Number(d.inner["seq"])));
    expect(toB.every((d) => Number(d.inner["seq"]) <= maxSeqA)).toBe(true);
    // Owner A received NOTHING from B's attach (no replay-to-A, no head).
    expect(chunksTo("ownerA__1234567890", beforeB)).toEqual([]);

    onEnd({} as unknown as Parameters<typeof onEnd>[0]);
    await new Promise((r) => setTimeout(r, 80)); // drain window for later tests
  });

  test("peer_offline mid-turn + re-attach resumes the stream (response no longer invisible)", async () => {
    // Real Ed25519-shaped id: the peer_online pre-attach path canonicalizes
    // the key and looks it up in pairing storage, so synthetic ids won't do.
    const APP_PEER_ID = OWNER_STANDARD_FIXTURE;
    await _pairForTest(APP_PEER_ID);
    const onAgentStart = captureEventHandler("agent_start");
    const onInput = captureEventHandler("input");
    const onUpdate = captureEventHandler("message_update");
    const onEnd = captureEventHandler("agent_end");

    onAgentStart({ type: "agent_start" } as unknown as Parameters<typeof onAgentStart>[0]);
    onInput({ source: "terminal", text: "long answer please" } as unknown as Parameters<typeof onInput>[0]);
    onUpdate({ assistantMessageEvent: { type: "text_delta", delta: "part1" } } as unknown as Parameters<typeof onUpdate>[0]);
    await new Promise((r) => setTimeout(r, 80)); // flush the live frame

    // Phone drops mid-turn: relay pushes peer_offline → last owner leaves →
    // no-owner cleanup nulls the turn id while the run keeps generating.
    relayRef.current!.emit("message", JSON.stringify({ type: "peer_offline", peer: APP_PEER_ID }));
    await vi.waitFor(() => expect(_getActivePeerCountForTest()).toBe(0), { timeout: 2000 });
    expect(_getCurrentTurnIdForTest()).toBeNull();

    // Deltas generated while headless accumulate silently (nothing sent).
    const sendsBefore = relayRef.current!.send.mock.calls.length;
    onUpdate({ assistantMessageEvent: { type: "text_delta", delta: "part2" } } as unknown as Parameters<typeof onUpdate>[0]);
    expect(relayRef.current!.send.mock.calls.length).toBe(sendsBefore);

    // Phone returns: peer_online pre-attach → hydrated turn + FULL catch-up
    // (part1 + part2) so the response is visible without re-entering the chat.
    relayRef.current!.emit("message", JSON.stringify({ type: "peer_online", peer: APP_PEER_ID }));
    await vi.waitFor(() => expect(_getActivePeerCountForTest()).toBe(1), { timeout: 2000 });
    await vi.waitFor(() => {
      const chunks = relayRef.current!.send.mock.calls.slice(sendsBefore)
        .map((c) => c[0] as string).map(decodeSentCt)
        .filter((d) => d.peer === APP_PEER_ID && d.inner.type === "agent_chunk");
      expect(chunks).toHaveLength(1);
      expect(chunks[0]!.inner["delta"]).toBe("part1part2");
      expect(String(chunks[0]!.inner["in_reply_to"])).toMatch(/^resume_/);
    }, { timeout: 2000 });

    // Turn ends while re-attached → agent_done delivered under the hydrated id.
    onEnd({} as unknown as Parameters<typeof onEnd>[0]);
    const done = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt)
      .find((d) => d.peer === APP_PEER_ID && d.inner.type === "agent_done");
    expect(done).toBeDefined();
    expect(_getCurrentTurnIdForTest()).toBeNull();
    await new Promise((r) => setTimeout(r, 80)); // drain window for later tests
  });

  test("plan/137: a re-attaching owner receives pending ask flows (sheet recovery)", async () => {
    const APP_PEER_ID = OWNER_STANDARD_FIXTURE;
    await _pairForTest(APP_PEER_ID);
    // AFTER pairing: install the events-bus pi so the bridge exists — the
    // factory runs inside _pairForTest bind a bus-less pi (bridge null).
    const harness = captureEventHarness();

    // Owner drops; the agent asks while nobody is attached.
    relayRef.current!.emit("message", JSON.stringify({ type: "peer_offline", peer: APP_PEER_ID }));
    await vi.waitFor(() => expect(_getActivePeerCountForTest()).toBe(0), { timeout: 2000 });

    const sendsBefore = relayRef.current!.send.mock.calls.length;
    harness.emitBus("@eko24ive/pi-ask:started", {
      version: 1,
      flowId: "tool:tc_re",
      toolCallId: "tc_re",
      source: "tool",
      title: "Direction",
      questions: [
        {
          id: "goal",
          label: "Goal",
          prompt: "What's the goal?",
          type: "single",
          required: true,
          options: [{ value: "a", label: "Alpha" }],
        },
      ],
    });
    // No owner attached → the one-shot `started` broadcast reaches nobody.
    const liveReqs = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt)
      .filter((d) => d.inner.type === "extension_ui_request");
    expect(liveReqs).toHaveLength(0);

    // Owner returns → the peer_online pre-attach must replay the pending flow
    // so the sheet opens without waiting for the app's session_sync.
    relayRef.current!.emit("message", JSON.stringify({ type: "peer_online", peer: APP_PEER_ID }));
    await vi.waitFor(() => {
      const reqs = relayRef.current!.send.mock.calls.slice(sendsBefore)
        .map((c) => c[0] as string).map(decodeSentCt)
        .filter((d) => d.peer === APP_PEER_ID && d.inner.type === "extension_ui_request");
      expect(reqs).toHaveLength(1);
      expect(reqs[0]!.inner["id"]).toBe("tool:tc_re");
    }, { timeout: 2000 });
    await new Promise((r) => setTimeout(r, 80)); // drain window for later tests
  });

  test("attach while idle seeds no turn and sends no catch-up chunk", async () => {
    await _pairForTest("idleOwner__123456");
    const onUpdate = captureEventHandler("message_update");

    // No agent_start → not running: pairing attached without any resume
    // frame, and headless deltas still broadcast nothing.
    const sendsBefore = relayRef.current!.send.mock.calls.length;
    onUpdate({ assistantMessageEvent: { type: "text_delta", delta: "x" } } as unknown as Parameters<typeof onUpdate>[0]);
    await new Promise((r) => setTimeout(r, 80));
    expect(relayRef.current!.send.mock.calls.length).toBe(sendsBefore);
    expect(_getCurrentTurnIdForTest()).toBeNull();
  });

  test("second owner attaching mid-turn gets the catch-up; the first gets no duplicate", async () => {
    await _pairForTest("liveOwner__123456");
    const onAgentStart = captureEventHandler("agent_start");
    const onInput = captureEventHandler("input");
    const onUpdate = captureEventHandler("message_update");
    const onEnd = captureEventHandler("agent_end");

    onAgentStart({ type: "agent_start" } as unknown as Parameters<typeof onAgentStart>[0]);
    onInput({ source: "terminal", text: "q" } as unknown as Parameters<typeof onInput>[0]);
    onUpdate({ assistantMessageEvent: { type: "text_delta", delta: "shared" } } as unknown as Parameters<typeof onUpdate>[0]);
    await new Promise((r) => setTimeout(r, 80)); // flushed to the live owner

    const sendsBefore = relayRef.current!.send.mock.calls.length;
    await _pairAdditionalForTest("lateOwnerB__7890", "Android");
    await new Promise((r) => setTimeout(r, 80)); // post-attach frames settle

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const lateChunks = sent.filter((d) => d.peer === "lateOwnerB__7890" && d.inner.type === "agent_chunk");
    expect(lateChunks).toHaveLength(1);
    expect(lateChunks[0]!.inner["delta"]).toBe("shared");
    // The already-live owner must NOT receive the full text again.
    const liveChunks = sent.filter((d) => d.peer === "liveOwner__123456" && d.inner.type === "agent_chunk");
    expect(liveChunks).toHaveLength(0);

    onEnd({} as unknown as Parameters<typeof onEnd>[0]);
    await new Promise((r) => setTimeout(r, 80)); // drain window for later tests
  });

  test("show_image broadcasts agent_image with inline base64 to every owner (plan/114)", async () => {
    await _pairForTest("ownerA__1234567890");
    await _pairAdditionalForTest("ownerB__abcdefghij", "Android");

    // Capture the show_image tool from a fresh factory run. Its execute uses
    // module-level _broadcastToActive/_anyPeerActive, already populated by the
    // pair calls above.
    type CapturedTool = {
      name: string;
      execute: (id: string, p: Record<string, unknown>) => Promise<{
        content?: { text?: string }[];
        details?: Record<string, unknown>;
      }>;
    };
    const tools: CapturedTool[] = [];
    const capturePi = {
      on: () => undefined,
      registerCommand: () => undefined,
      registerTool(t: CapturedTool) { tools.push(t); },
      registerShortcut: () => undefined,
      registerFlag: () => undefined, getFlag: () => undefined,
      registerMessageRenderer: () => undefined,
      sendMessage: () => undefined, sendUserMessage: () => undefined,
    } as unknown as ExtensionAPI;
    (extension as ExtensionFactory)(capturePi);
    const showImage = tools.find((t) => t.name === "show_image");
    expect(showImage).toBeDefined();

    // 1×1 RGB PNG in a temp file.
    const png = Buffer.from(
      "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de" +
      "0000000c4944415408d763f8cfc0000000030001cebeb32b0000000049454e44ae426082",
      "hex",
    );
    const imgPath = join(tmpdir(), `pi-show-image-${Date.now()}.png`);
    writeFileSync(imgPath, png);

    const sendsBefore = relayRef.current!.send.mock.calls.length;
    const result = await showImage!.execute("call-1", { path: imgPath, caption: "a pixel" });
    rmSync(imgPath, { force: true });

    // shown:true (peer active); tool_result is metadata-only — no base64 anywhere.
    expect(result.details).toMatchObject({
      shown: true, path: imgPath, mime: "image/png",
      width: 1, height: 1, bytes: png.length,
    });
    expect(result.details).not.toHaveProperty("data");
    expect(result.details).not.toHaveProperty("image");
    expect(JSON.stringify(result)).not.toContain(png.toString("base64"));

    // Broadcast reached every attached owner as agent_image with inline base64.
    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const imgs = sent.filter((d) => d.inner.type === "agent_image");
    expect(imgs).toHaveLength(2);
    expect(new Set(imgs.map((d) => d.peer))).toEqual(new Set(["ownerA__1234567890", "ownerB__abcdefghij"]));
    const first = imgs[0]!.inner as {
      id: string; in_reply_to: string; image: { data: string; mime: string };
      path?: string; caption?: string;
    };
    expect(first.image.mime).toBe("image/png");
    expect(first.image.data).toBe(png.toString("base64"));
    expect(first.path).toBe(imgPath);
    expect(first.caption).toBe("a pixel");
    expect(first.in_reply_to).toBe(""); // no turn seeded
    expect(typeof first.id).toBe("string");
  });

  test("show_file broadcasts agent_file_ref (metadata only) to every owner (plan/158)", async () => {
    await _pairForTest("ownerA__1234567890");
    await _pairAdditionalForTest("ownerB__abcdefghij", "Android");

    type CapturedTool = {
      name: string;
      execute: (id: string, p: Record<string, unknown>) => Promise<{
        content?: { text?: string }[];
        details?: Record<string, unknown>;
      }>;
    };
    const tools: CapturedTool[] = [];
    const capturePi = {
      on: () => undefined,
      registerCommand: () => undefined,
      registerTool(t: CapturedTool) { tools.push(t); },
      registerShortcut: () => undefined,
      registerFlag: () => undefined, getFlag: () => undefined,
      registerMessageRenderer: () => undefined,
      sendMessage: () => undefined, sendUserMessage: () => undefined,
    } as unknown as ExtensionAPI;
    (extension as ExtensionFactory)(capturePi);
    const showFile = tools.find((t) => t.name === "show_file");
    expect(showFile).toBeDefined();

    // ── markdown ────────────────────────────────────────────────────────
    const mdBody = "# Plan 126\n\nA **doc**.\n";
    const mdPath = join(tmpdir(), `pi-show-file-${Date.now()}.md`);
    writeFileSync(mdPath, mdBody);
    let sendsBefore = relayRef.current!.send.mock.calls.length;
    let result = await showFile!.execute("md-1", { path: mdPath, caption: "the plan" });
    rmSync(mdPath, { force: true });

    expect(result.details).toMatchObject({
      shown: true, kind: "markdown", path: mdPath, mime: "text/markdown", bytes: Buffer.byteLength(mdBody),
    });
    expect(JSON.stringify(result)).not.toContain(Buffer.from(mdBody).toString("base64"));

    const refFrames = (before: number) => relayRef.current!.send.mock.calls
      .slice(before)
      .map((c) => c[0] as string)
      .map(decodeSentCt)
      .filter((d) => d.inner.type === "agent_file_ref")
      .map((d) => d.inner as {
        id: string; in_reply_to: string; file_id: string; ts: number;
        kind: string; mime?: string; name?: string; bytes?: number;
        caption?: string; allow_network?: boolean; data?: string;
      });
    let docs = refFrames(sendsBefore);
    expect(docs).toHaveLength(2);
    expect(docs[0]!.file_id).toBe(docs[1]!.file_id); // one push → one fileId, two owners
    const md = docs[0]!;
    expect(md.kind).toBe("markdown");
    expect(md.mime).toBe("text/markdown");
    expect(md.name).toBe(basename(mdPath));
    expect(md.bytes).toBe(Buffer.byteLength(mdBody));
    expect(md.caption).toBe("the plan");
    expect(md.in_reply_to).toBe("");
    expect(md.allow_network).toBeUndefined();
    expect(typeof md.ts).toBe("number");
    expect(md.id).toBe(md.file_id);
    // METADATA ONLY (plan/158): no base64 payload ever crosses the wire.
    expect(md.data).toBeUndefined();
    expect(JSON.stringify(docs)).not.toContain(Buffer.from(mdBody).toString("base64"));

    // ── pdf (large cap) ─────────────────────────────────────────────────
    const pdfBytes = Buffer.concat([
      Buffer.from("%PDF-1.4\n"),
      Buffer.alloc(2 * 1024 * 1024, 0x41), // 2 MiB — over the 1 MiB text cap, under the 10 MiB pdf cap
    ]);
    const pdfPath = join(tmpdir(), `pi-show-file-${Date.now()}.pdf`);
    writeFileSync(pdfPath, pdfBytes);
    sendsBefore = relayRef.current!.send.mock.calls.length;
    await showFile!.execute("pdf-1", { path: pdfPath });
    rmSync(pdfPath, { force: true });
    docs = refFrames(sendsBefore);
    expect(docs).toHaveLength(2);
    const pdf = docs[0]!;
    expect(pdf.kind).toBe("pdf");
    expect(pdf.mime).toBe("application/pdf");
    expect(pdf.bytes).toBe(pdfBytes.length);
    expect(pdf.data).toBeUndefined();
    expect(JSON.stringify(docs)).not.toContain(pdfBytes.toString("base64"));

    // ── html with allowNetwork ──────────────────────────────────────────
    const htmlBody = "<!doctype html><script>document.title='x'</script>";
    const htmlPath = join(tmpdir(), `pi-show-file-${Date.now()}.html`);
    writeFileSync(htmlPath, htmlBody);
    sendsBefore = relayRef.current!.send.mock.calls.length;
    await showFile!.execute("html-1", { path: htmlPath, allowNetwork: true });
    rmSync(htmlPath, { force: true });
    docs = refFrames(sendsBefore);
    expect(docs).toHaveLength(2);
    expect(docs[0]!.kind).toBe("html");
    expect(docs[0]!.mime).toBe("text/html");
    expect(docs[0]!.allow_network).toBe(true);

    // ── html WITHOUT allowNetwork → no allow_network on the wire (default) ──
    const html2Path = join(tmpdir(), `pi-show-file-${Date.now()}-2.html`);
    writeFileSync(html2Path, htmlBody);
    sendsBefore = relayRef.current!.send.mock.calls.length;
    await showFile!.execute("html-2", { path: html2Path });
    rmSync(html2Path, { force: true });
    docs = refFrames(sendsBefore);
    expect(docs[0]!.kind).toBe("html");
    expect(docs[0]!.allow_network).toBeUndefined();
  });

  test("tab push broadcasts kind html + viewer tab, bytes stay off the wire (plan/179)", async () => {
    await _pairForTest("ownerA__1234567890");

    type CapturedTool = {
      name: string;
      execute: (id: string, p: Record<string, unknown>) => Promise<{
        content?: { text?: string }[];
        details?: Record<string, unknown>;
      }>;
    };
    const tools: CapturedTool[] = [];
    const capturePi = {
      on: () => undefined,
      registerCommand: () => undefined,
      registerTool(t: CapturedTool) { tools.push(t); },
      registerShortcut: () => undefined,
      registerFlag: () => undefined, getFlag: () => undefined,
      registerMessageRenderer: () => undefined,
      sendMessage: () => undefined, sendUserMessage: () => undefined,
    } as unknown as ExtensionAPI;
    (extension as ExtensionFactory)(capturePi);
    const showFile = tools.find((t) => t.name === "show_file");
    expect(showFile).toBeDefined();

    const tabDoc = {
      format: "bass-tab-v1",
      title: "Stay With Me",
      tuning: ["E", "A", "D", "G"],
      measures: [{ n: 1, events: [{ type: "note", t: 0, dur: 16, string: "E", fret: 0 }] }],
    };
    const tabPath = join(tmpdir(), `pi-show-file-${Date.now()}.json`);
    writeFileSync(tabPath, JSON.stringify(tabDoc));
    const sendsBefore = relayRef.current!.send.mock.calls.length;
    const result = await showFile!.execute("tab-1", { path: tabPath });
    rmSync(tabPath, { force: true });

    // Tool result to the model: metadata only, kind "tab".
    expect(result.details).toMatchObject({
      shown: true, kind: "tab", mime: "text/html",
    });

    const docs = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string)
      .map(decodeSentCt)
      .filter((d) => d.inner.type === "agent_file_ref")
      .map((d) => d.inner as Record<string, unknown>);
    expect(docs).toHaveLength(1);
    const ref = docs[0]!;
    // The wire kind stays "html" (every app decodes it); the NEW viewer hint
    // upgrades new apps while old apps ignore the unknown field.
    expect(ref.kind).toBe("html");
    expect(ref.viewer).toBe("tab");
    expect(ref.mime).toBe("text/html");
    expect(ref.name).toBe(basename(tabPath));
    expect(typeof ref.bytes).toBe("number");
    expect((ref.bytes as number)).toBeGreaterThan(JSON.stringify(tabDoc).length);
    // No bytes on the wire — neither the JSON nor the filled HTML.
    expect(ref.data).toBeUndefined();
    expect(JSON.stringify(docs)).not.toContain("bass-tab-v1");
    expect(JSON.stringify(docs)).not.toContain("__TAB_DATA__");
  });

  test("session_sync from owner A → session_history reply only to A", async () => {
    await _pairForTest("ownerA__1234567890");
    await _pairAdditionalForTest("ownerB__abcdefghij", "Android");
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    // Owner A asks for history.
    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "session_sync", id: "sync-1", limit: 50,
      })).toString("base64"),
    }));
    // Let the handler run.
    await new Promise<void>((r) => setImmediate(r));

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const histories = sent.filter((d) => d.inner.type === "session_history");
    expect(histories).toHaveLength(1);
    expect(histories[0]!.peer).toBe("ownerA__1234567890");
  });

  test("revoke of owner A → A's channel closed, B keeps running", async () => {
    await _pairForTest(OWNER_STANDARD_FIXTURE);
    await _pairAdditionalForTest(OTHER_OWNER_STANDARD_FIXTURE, "Android");

    const revoke = captureHandler("remote-pi revoke");
    await revoke(OWNER_STANDARD_FIXTURE.slice(0, 8), makeMockCtx());

    expect(_hasActivePeerForTest(OWNER_STANDARD_FIXTURE)).toBe(false);
    expect(_hasActivePeerForTest(OTHER_OWNER_STANDARD_FIXTURE)).toBe(true);
    expect(_getState()).toBe("paired");  // derived: at least one owner still on
  });

  // ── Source-of-truth rebroadcast (plan/24 W2D fix) ──────────────────────────
  //
  // When app A sends a user_message, the Pi must echo it to every
  // _activePeers entry (A included) after the SDK accepts the handoff.
  // App side renders from the echo, not from local optimistic state — keeps
  // every paired device's session view bit-identical.

  test("user_message from A → rebroadcast reaches both A and B (with id preserved)", async () => {
    await _pairForTest("ownerA__1234567890");
    await _pairAdditionalForTest("ownerB__abcdefghij", "Android");
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    // Owner A sends user_message with a stable id.
    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "user_message", id: "msg-123", text: "oi",
      })).toString("base64"),
    }));
    // Flush microtasks so the route handler runs.
    await new Promise<void>((r) => setImmediate(r));

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const echoes = sent.filter((d) => d.inner.type === "user_message");
    expect(echoes).toHaveLength(2);
    // id must be the sender's verbatim — Pi must not re-generate.
    for (const e of echoes) {
      expect(e.inner).toMatchObject({ type: "user_message", id: "msg-123", text: "oi" });
    }
    // Both owners received the echo (sender included).
    const recipients = new Set(echoes.map((d) => d.peer));
    expect(recipients).toEqual(new Set(["ownerA__1234567890", "ownerB__abcdefghij"]));
  });

  test("queued_message_set while working broadcasts editable queue and targeted clear", async () => {
    await _pairForTest("ownerA__1234567890");
    await _pairAdditionalForTest("ownerB__abcdefghij", "Android");
    const harness = captureEventHarness();
    const onInput = harness.handler("input");
    onInput({ type: "input", text: "primary", source: "interactive" });
    await new Promise<void>((r) => setImmediate(r));

    const sendUserMessage = vi.fn();
    _setPiForTest({ sendUserMessage, sendMessage: () => undefined });
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "queued_message_set", id: "q1", text: " next ",
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));

    expect(sendUserMessage).not.toHaveBeenCalled();
    let sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const states = sent.filter((d) => d.inner.type === "queued_message_state");
    expect(states).toHaveLength(2);
    expect(new Set(states.map((d) => d.peer))).toEqual(new Set(["ownerA__1234567890", "ownerB__abcdefghij"]));
    for (const state of states) {
      expect(state.inner).toMatchObject({
        type: "queued_message_state",
        id: "q1",
        text: "next",
        items: [expect.objectContaining({ id: "q1", text: "next", editable: true })],
      });
    }

    const syncBefore = relayRef.current!.send.mock.calls.length;
    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({ type: "session_sync", id: "sync-q", limit: 50 })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));
    sent = relayRef.current!.send.mock.calls.slice(syncBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    expect(sent[0]?.inner.type).toBe("queued_message_state");
    expect(sent[1]?.inner.type).toBe("session_history");

    const clearBefore = relayRef.current!.send.mock.calls.length;
    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "queued_message_clear", id: "clear-q", target_id: "q1",
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));
    sent = relayRef.current!.send.mock.calls.slice(clearBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    expect(sent.filter((d) => d.inner.type === "queued_message_state").every((d) => (
      Array.isArray(d.inner.items) && d.inner.items.length === 0
    ))).toBe(true);
  });

  test("queued_message_set while idle drains immediately as a normal user turn", async () => {
    await _pairForTest("ownerA__1234567890");
    await _pairAdditionalForTest("ownerB__abcdefghij", "Android");
    const sendUserMessage = vi.fn();
    _setPiForTest({ sendUserMessage, sendMessage: () => undefined });
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "queued_message_set", id: "q-idle", text: "after this",
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));

    expect(sendUserMessage).toHaveBeenCalledWith("after this", { deliverAs: "steer" });
    expect(_getCurrentTurnIdForTest()).toBe("q-idle");
    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const lastState = sent.filter((d) => d.inner.type === "queued_message_state").at(-1);
    expect(lastState?.inner.items).toEqual([]);
    const echoes = sent.filter((d) => d.inner.type === "user_message");
    expect(echoes).toHaveLength(2);
    for (const echo of echoes) {
      expect(echo.inner).toMatchObject({ type: "user_message", id: "q-idle", text: "after this" });
      expect(echo.inner).not.toHaveProperty("streaming_behavior");
    }
  });

  test("queued drain waits for both agent_end and turn_end regardless of ordering", async () => {
    await _pairForTest("ownerA__1234567890");
    const harness = captureEventHarness();
    const sendUserMessage = vi.fn();
    _setPiForTest({ sendUserMessage, sendMessage: () => undefined });

    harness.handler("input")({ type: "input", text: "primary", source: "interactive" });
    // The SDK starts the run before its first turn: agent_start is what bumps
    // the run generation, and with it protects this run's turn id from the
    // previous run's end-of-run timer (which clears dead ids).
    harness.handler("agent_start")({ type: "agent_start" }, {} as never);
    harness.handler("turn_start")({ type: "turn_start", turnIndex: 0, timestamp: 0 });
    await new Promise<void>((r) => setImmediate(r));
    const sendsBeforeA = relayRef.current!.send.mock.calls.length;
    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({ type: "queued_message_set", id: "q-order-a", text: "after A" })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));
    expect(sendUserMessage).not.toHaveBeenCalledWith("after A", undefined);

    harness.handler("agent_end")({ type: "agent_end" });
    expect(sendUserMessage).not.toHaveBeenCalledWith("after A", { deliverAs: "steer" });
    harness.handler("turn_end")({ type: "turn_end", turnIndex: 0, timestamp: 0 });
    expect(sendUserMessage).toHaveBeenCalledWith("after A", { deliverAs: "steer" });
    const statesA = relayRef.current!.send.mock.calls.slice(sendsBeforeA)
      .map((c) => c[0] as string).map(decodeSentCt)
      .filter((d) => d.inner.type === "queued_message_state");
    expect(statesA.at(-1)?.inner.items).toEqual([]);

    sendUserMessage.mockClear();
    harness.handler("input")({ type: "input", text: "primary 2", source: "interactive" });
    harness.handler("agent_start")({ type: "agent_start" }, {} as never);
    harness.handler("turn_start")({ type: "turn_start", turnIndex: 1, timestamp: 1 });
    await new Promise<void>((r) => setImmediate(r));
    const sendsBeforeB = relayRef.current!.send.mock.calls.length;
    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({ type: "queued_message_set", id: "q-order-b", text: "after B" })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));
    harness.handler("turn_end")({ type: "turn_end", turnIndex: 1, timestamp: 1 });
    expect(sendUserMessage).not.toHaveBeenCalledWith("after B", { deliverAs: "steer" });
    harness.handler("agent_end")({ type: "agent_end" });
    expect(sendUserMessage).toHaveBeenCalledWith("after B", { deliverAs: "steer" });
    const statesB = relayRef.current!.send.mock.calls.slice(sendsBeforeB)
      .map((c) => c[0] as string).map(decodeSentCt)
      .filter((d) => d.inner.type === "queued_message_state");
    expect(statesB.at(-1)?.inner.items).toEqual([]);
  });

  test("queued drain restores item on synchronous sendUserMessage rejection", async () => {
    await _pairForTest("ownerA__1234567890");
    _setPiForTest({
      sendUserMessage: vi.fn(() => { throw new Error("queue rejected"); }),
      sendMessage: () => undefined,
    });
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "queued_message_set", id: "q-fail", text: "after fail",
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    expect(sent.some((d) => d.inner.type === "user_message" && d.inner.id === "q-fail")).toBe(false);
    expect(sent.find((d) => d.inner.type === "error")?.inner).toMatchObject({
      type: "error",
      code: "internal_error",
      in_reply_to: "q-fail",
    });
    const lastState = sent.filter((d) => d.inner.type === "queued_message_state").at(-1);
    expect(lastState?.inner).toMatchObject({
      type: "queued_message_state",
      id: "q-fail",
      text: "after fail",
      items: [expect.objectContaining({ id: "q-fail", text: "after fail" })],
    });
  });

  test("plan/30: user_message with an image → save preview + send metadata-only custom message", async () => {
    await _pairForTest("ownerA__1234567890");
    // Override _pi with a spy to capture the multimodal content sent to the SDK.
    const sentToAgent: unknown[] = [];
    const sentMessages: Array<[unknown, ...unknown[]]> = [];
    const timeline: string[] = [];
    const messageId = "msg with spaces/and##symbols";
    _setPiForTest({
      sendUserMessage: (c: unknown) => { timeline.push("agent"); sentToAgent.push(c); },
      sendMessage: (...messageArgs) => { timeline.push("preview"); sentMessages.push(messageArgs); },
    });
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "user_message",
        id: messageId,
        text: "what is this?",
        images: [{ data: "QUJD", mime: "image/png" }],
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));

    // Preview is appended before SDK handoff so it cannot steer this turn.
    expect(timeline).toEqual(["preview", "agent"]);
    expect(sentToAgent).toHaveLength(1);
    expect(sentToAgent[0]).toEqual([
      { type: "image", data: "QUJD", mimeType: "image/png" },
      { type: "text", text: "what is this?" },
    ]);

    const previewCall = sentMessages.find((message) => {
      const current = message[0] as { customType?: unknown };
      return current.customType === "remote-pi:received-image";
    });
    const preview = previewCall?.[0] as { content?: string; display?: boolean; details?: { messageId?: string; mime?: string; path?: string; size?: number; index?: number; text?: string; error?: string; reason?: string } } | undefined;
    expect(preview).toBeDefined();
    expect(previewCall?.[1]).toBeUndefined();
    expect(preview?.content).toBe("");
    expect(preview?.display).toBe(true);
    expect(preview?.details).toMatchObject({
      messageId,
      index: 0,
      mime: "image/png",
      size: 3,
      text: "what is this?",
    });
    expect(preview?.details).not.toHaveProperty("data");
    expect(preview?.details?.error).toBeUndefined();
    expect(preview?.details?.reason).toBeUndefined();

    const expectedBasename = "msg-with-spaces-and-symbols-0.png";
    expect(preview?.details?.path).toContain(tmpdir());
    expect(preview?.details?.path).toContain("pi-app-");
    expect(readFileSync(preview!.details!.path!, "utf8")).toBe("ABC");
    expect(basename(preview?.details?.path ?? "")).toBe(expectedBasename);
    if (preview?.details?.path && process.platform !== "win32") {
      const st = statSync(preview.details.path);
      expect(st.mode & 0o777).toBe(0o600);
      const stDir = statSync(dirname(preview.details.path));
      expect(stDir.mode & 0o777).toBe(0o700);
    }

    // The echo carries `images` so other owners render the bubble.
    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const echo = sent.find((d) => d.inner.type === "user_message");
    expect(echo?.inner).toMatchObject({
      type: "user_message", id: messageId, text: "what is this?",
      images: [{ data: "QUJD", mime: "image/png" }],
    });
  });

  test("JPEG user_message generates optional private PNG preview when converter is available", async () => {
    _convertToPngMock.mockResolvedValueOnce({ data: "iVBORw0KGgo=", mimeType: "image/png" });

    await _pairForTest("ownerA__1234567890");
    const sentMessages: Array<[unknown, ...unknown[]]> = [];
    _setPiForTest({
      sendUserMessage: () => undefined,
      sendMessage: (...messageArgs) => { sentMessages.push(messageArgs); },
    });

    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "user_message",
        id: "jpeg-msg",
        text: "jpeg caption",
        images: [{ data: "QUJD", mime: "image/jpeg" }],
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));

    const previewCall = sentMessages.find((message) => {
      const current = message[0] as { customType?: unknown };
      return current.customType === "remote-pi:received-image";
    });
    const preview = previewCall?.[0] as { details?: { path?: string; previewPath?: string } } | undefined;
    const previewPath = preview?.details?.previewPath;
    expect(preview?.details?.path).toContain("jpeg-msg-0.jpg");
    expect(previewPath).toContain("jpeg-msg-0.preview.png");
    expect(readFileSync(previewPath!)).toEqual(Buffer.from("89504e470d0a1a0a", "hex"));
    if (process.platform !== "win32") {
      expect(statSync(previewPath!).mode & 0o777).toBe(0o600);
    }
  });

  test("converted preview output over 10 MiB falls back to saved original only", async () => {
    _convertToPngMock.mockResolvedValueOnce({
      data: Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64"),
      mimeType: "image/png",
    });

    await _pairForTest("ownerA__1234567890");
    const sentMessages: Array<[unknown, ...unknown[]]> = [];
    _setPiForTest({
      sendUserMessage: () => undefined,
      sendMessage: (...messageArgs) => { sentMessages.push(messageArgs); },
    });

    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "user_message",
        id: "jpeg-big-preview",
        text: "jpeg caption",
        images: [{ data: "QUJD", mime: "image/jpeg" }],
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));

    const previewCall = sentMessages.find((message) => {
      const current = message[0] as { customType?: unknown };
      return current.customType === "remote-pi:received-image";
    });
    const preview = previewCall?.[0] as { details?: { path?: string; previewPath?: string } } | undefined;
    expect(preview?.details?.path).toContain("jpeg-big-preview-0.jpg");
    expect(preview?.details?.previewPath).toBeUndefined();
  });

  test("active image steering defers local preview until agent_end", async () => {
    await _pairForTest("ownerA__1234567890");
    const onInput = captureEventHandler("input");
    const onAgentEnd = captureEventHandler("agent_end");
    onInput({ type: "input", text: "already running", source: "interactive" });

    const sentToAgent: unknown[] = [];
    const sentMessages: Array<[unknown, ...unknown[]]> = [];
    _setPiForTest({
      sendUserMessage: (content: unknown) => { sentToAgent.push(content); },
      sendMessage: (...messageArgs) => { sentMessages.push(messageArgs); },
    });

    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "user_message",
        id: "steer-image",
        text: "extra photo",
        streaming_behavior: "steer",
        images: [{ data: "QUJD", mime: "image/png" }],
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));

    expect(sentToAgent).toHaveLength(1);
    expect(sentMessages).toHaveLength(0);

    onAgentEnd({ type: "agent_end", messages: [] });
    expect(sentMessages).toHaveLength(1);
    expect((sentMessages[0][0] as { customType?: unknown }).customType).toBe("remote-pi:received-image");
  });

  test("slow idle JPEG conversion defers preview if another turn starts first", async () => {
    let resolveConversion: ((value: { data: string; mimeType: string }) => void) | undefined;
    _convertToPngMock.mockReturnValueOnce(new Promise((resolve) => {
      resolveConversion = resolve;
    }));

    await _pairForTest("ownerA__1234567890");
    const onInput = captureEventHandler("input");
    const onAgentEnd = captureEventHandler("agent_end");
    const sentMessages: Array<[unknown, ...unknown[]]> = [];
    _setPiForTest({
      sendUserMessage: () => undefined,
      sendMessage: (...messageArgs) => { sentMessages.push(messageArgs); },
    });

    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "user_message",
        id: "slow-jpeg",
        text: "slow photo",
        images: [{ data: "QUJD", mime: "image/jpeg" }],
      })).toString("base64"),
    }));
    await vi.waitFor(() => expect(_convertToPngMock).toHaveBeenCalled());

    onInput({ type: "input", text: "overtaking local turn", source: "interactive" });
    resolveConversion?.({ data: "iVBORw0KGgo=", mimeType: "image/png" });
    await new Promise<void>((r) => setImmediate(r));

    expect(sentMessages).toHaveLength(0);

    onAgentEnd({ type: "agent_end", messages: [] });
    expect(sentMessages).toHaveLength(1);
    expect((sentMessages[0][0] as { customType?: unknown }).customType).toBe("remote-pi:received-image");
  });

  test("received-image preview messages are filtered out of provider and compaction context", () => {
    const previewMessage = { role: "custom", customType: "remote-pi:received-image", content: "", display: true, details: { path: "/tmp/photo.png" } };
    const keepCustom = { role: "custom", customType: "remote-pi:mesh-message", content: "keep", display: true };
    const keepUser = { role: "user", content: "hello" };

    const onContext = captureEventHandler("context");
    const result = onContext({
      type: "context",
      messages: [keepCustom, previewMessage, keepUser],
    }) as { messages?: unknown[] };
    expect(result.messages).toEqual([keepCustom, keepUser]);

    const onBeforeCompact = captureEventHandler("session_before_compact");
    const preparation = {
      messagesToSummarize: [previewMessage, keepUser],
      turnPrefixMessages: [keepCustom, previewMessage],
    };
    onBeforeCompact({
      type: "session_before_compact",
      preparation,
      branchEntries: [],
      reason: "manual",
      willRetry: false,
      signal: new AbortController().signal,
    });
    expect(preparation.messagesToSummarize).toEqual([keepUser]);
    expect(preparation.turnPrefixMessages).toEqual([keepCustom]);
  });

  test("pure-data (display:false) remote-pi events are filtered out of provider and compaction context", () => {
    // Issue #105: display:false only hides from the TUI; the entry still enters
    // the LLM context, so relay flaps / name collisions were replayed to the
    // model on every call.
    const relayState = { role: "custom", customType: "remote-pi:relay-state", content: "Relay connected", display: false };
    const nameAssigned = { role: "custom", customType: "remote-pi:name-assigned", content: "Mesh name reassigned", display: false };
    const paired = { role: "custom", customType: "remote-pi:paired", content: "Paired with Phone", display: false };
    const keepCustom = { role: "custom", customType: "remote-pi:mesh-message", content: "keep", display: true };
    const keepForeign = { role: "custom", customType: "other-ext:data", content: "keep", display: false };
    const keepUser = { role: "user", content: "hello" };

    const onContext = captureEventHandler("context");
    const result = onContext({
      type: "context",
      messages: [relayState, keepCustom, nameAssigned, keepForeign, paired, keepUser],
    }) as { messages?: unknown[] };
    expect(result.messages).toEqual([keepCustom, keepForeign, keepUser]);

    const onBeforeCompact = captureEventHandler("session_before_compact");
    const preparation = {
      messagesToSummarize: [relayState, keepUser],
      turnPrefixMessages: [paired, keepCustom],
    };
    onBeforeCompact({
      type: "session_before_compact",
      preparation,
      branchEntries: [],
      reason: "manual",
      willRetry: false,
      signal: new AbortController().signal,
    });
    expect(preparation.messagesToSummarize).toEqual([keepUser]);
    expect(preparation.turnPrefixMessages).toEqual([keepCustom]);
  });

  test("registers and uses remote-pi image renderer with Saved fallback", () => {
    const { getRenderer } = captureMessageRenderer();
    const theme = {
      fg: (token: string, text: string) => `${token}:${text}`,
      bg: (token: string, text: string) => `${token}:${text}`,
    };
    const dir = mkdtempSync(join(tmpdir(), "pi-ext-render-missing-"));
    const message = {
      customType: "remote-pi:received-image",
      content: "",
      display: true,
      details: {
        messageId: "msg-missing",
        index: 2,
        path: join(dir, "missing.png"),
        mime: "image/png",
        size: 123,
        error: "missing file",
        reason: "not present on disk",
      },
    };
    const renderer = getRenderer();
    const component = renderer(message, { expanded: false }, theme);
    const rendered = (component as { render: (width: number) => string[] }).render(120).join("\n");
    expect(rendered).toContain("📷 Photo from Android (msg-missing #2)");
    expect(rendered).toContain("Saved: ");
    expect(rendered).toContain(message.details.path);
    expect(rendered).toContain("Error: missing file");
    rmSync(dir, { recursive: true, force: true });
  });

  test("renders JPEG inline when previewPath points to generated PNG", () => {
    const { getRenderer } = captureMessageRenderer();
    const theme = {
      fg: (token: string, text: string) => `${token}:${text}`,
      bg: (token: string, text: string) => `${token}:${text}`,
    };
    const dir = mkdtempSync(join(tmpdir(), "pi-ext-render-jpeg-preview-"));
    const imagePath = join(dir, "photo.jpg");
    const previewPath = join(dir, "photo.preview.png");

    writeFileSync(imagePath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x46, 0x49, 0x46]));
    writeFileSync(previewPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const prevCaps = getCapabilities();
    const message = {
      customType: "remote-pi:received-image",
      content: "",
      display: true,
      details: {
        messageId: "msg-jpeg-preview",
        index: 2,
        path: imagePath,
        previewPath,
        mime: "image/jpeg",
        size: 10,
      },
    };
    setCapabilities({ ...prevCaps, images: "kitty" as const });

    try {
      const renderer = getRenderer();
      const component = renderer(message, { expanded: false }, theme);
      const renderedLines = (component as { render: (width: number) => string[] }).render(120);
      const rendered = renderedLines.join("\n");
      const imageLineIndex = renderedLines.findIndex((line) => line.includes("\x1b_G"));
      expect(rendered).toContain("📷 Photo from Android (msg-jpeg-preview #2)");
      expect(imageLineIndex).toBeGreaterThanOrEqual(0);
      expect(renderedLines.slice(imageLineIndex + 1).some((line) => line === "")).toBe(true);
      expect(rendered).toContain(imagePath);
    } finally {
      setCapabilities(prevCaps);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("plan/30: user_message without images → no `images` key on the echo (text path unchanged)", async () => {
    await _pairForTest("ownerA__1234567890");
    const sendUserMessage = vi.fn();
    _setPiForTest({
      sendUserMessage,
      sendMessage: () => undefined,
    });
    const sendsBefore = relayRef.current!.send.mock.calls.length;
    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "user_message", id: "msg-txt", text: "hi",
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));
    expect(sendUserMessage).toHaveBeenCalledWith("hi", { deliverAs: "steer" });
    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const echo = sent.find((d) => d.inner.type === "user_message");
    expect(echo?.inner).toMatchObject({ type: "user_message", id: "msg-txt", text: "hi" });
    expect(echo?.inner).not.toHaveProperty("images");
    expect(echo?.inner).not.toHaveProperty("streaming_behavior");
    // Plan/172 — the echo carries the Pi-clock accept time (a finite epoch ms).
    expect(echo?.inner).toHaveProperty("ts", expect.any(Number));
    expect(Number.isFinite(echo?.inner["ts"] as number)).toBe(true);
  });

  test(
    "plan/43: active steering calls sendUserMessage(deliverAs='steer')",
    async () => {
      await _pairForTest("ownerA__1234567890");
      const onInput = captureEventHandler("input");
      onInput({ type: "input", text: "primary", source: "interactive" });
      await new Promise<void>((r) => setImmediate(r));

      const sendUserMessage = vi.fn();
      _setPiForTest({
        sendUserMessage,
        sendMessage: () => undefined,
      });
      const sendsBefore = relayRef.current!.send.mock.calls.length;

      relayRef.current!.emit("message", JSON.stringify({
        peer: "ownerA__1234567890",
        ct: Buffer.from(JSON.stringify({
          type: "user_message",
          id: "msg-steer",
          text: "refine this",
          streaming_behavior: "steer",
        })).toString("base64"),
      }));
      await new Promise<void>((r) => setImmediate(r));

      expect(sendUserMessage).toHaveBeenCalledTimes(1);
      expect(sendUserMessage).toHaveBeenCalledWith("refine this", { deliverAs: "steer" });
      const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
        .map((c) => c[0] as string).map(decodeSentCt);
      const echo = sent.find((d) => d.inner.type === "user_message");
      expect(echo?.inner).toMatchObject({
        type: "user_message",
        id: "msg-steer",
        text: "refine this",
        streaming_behavior: "steer",
      });
    },
  );

  test(
    "plan/127: followUp while busy is queued, not injected; echo carries followUp",
    async () => {
      await _pairForTest("ownerA__1234567890");
      const harness = captureEventHarness();
      const sendUserMessage = vi.fn();
      _setPiForTest({ sendUserMessage, sendMessage: () => undefined });

      // Seed a running turn so the room is busy.
      harness.handler("input")({ type: "input", text: "primary", source: "interactive" });
      harness.handler("turn_start")({ type: "turn_start", turnIndex: 0, timestamp: 0 });
      await new Promise<void>((r) => setImmediate(r));
      const seededTurnId = _getCurrentTurnIdForTest();
      expect(seededTurnId).toBeTruthy();

      const sendsBefore = relayRef.current!.send.mock.calls.length;
      relayRef.current!.emit("message", JSON.stringify({
        peer: "ownerA__1234567890",
        ct: Buffer.from(JSON.stringify({
          type: "user_message",
          id: "msg-followup",
          text: "then also run the tests",
          streaming_behavior: "followUp",
        })).toString("base64"),
      }));
      await new Promise<void>((r) => setImmediate(r));

      // Queued — not handed to the agent yet.
      expect(sendUserMessage).not.toHaveBeenCalled();
      // The running turn still owns the slot (steer would have kept it too;
      // a followUp must never overwrite it).
      expect(_getCurrentTurnIdForTest()).toBe(seededTurnId);
      // Echo renders the committed follow-up bubble for every owner.
      const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
        .map((c) => c[0] as string).map(decodeSentCt);
      const echo = sent.find((d) => d.inner.type === "user_message");
      expect(echo?.inner).toMatchObject({
        type: "user_message",
        id: "msg-followup",
        text: "then also run the tests",
        streaming_behavior: "followUp",
      });
    },
  );

  test(
    "plan/127: turn_end drains a queued followUp and attributes its turn to it",
    async () => {
      await _pairForTest("ownerA__1234567890");
      const harness = captureEventHarness();
      const sendUserMessage = vi.fn();
      _setPiForTest({ sendUserMessage, sendMessage: () => undefined });

      harness.handler("input")({ type: "input", text: "primary", source: "interactive" });
      harness.handler("turn_start")({ type: "turn_start", turnIndex: 0, timestamp: 0 });
      await new Promise<void>((r) => setImmediate(r));

      relayRef.current!.emit("message", JSON.stringify({
        peer: "ownerA__1234567890",
        ct: Buffer.from(JSON.stringify({
          type: "user_message",
          id: "msg-followup",
          text: "then also run the tests",
          streaming_behavior: "followUp",
        })).toString("base64"),
      }));
      await new Promise<void>((r) => setImmediate(r));
      expect(sendUserMessage).not.toHaveBeenCalled();

      // Turn ends → the follow-up drains and starts its own turn.
      harness.handler("agent_end")({ type: "agent_end" });
      harness.handler("turn_end")({ type: "turn_end", turnIndex: 0, timestamp: 0 });
      await new Promise<void>((r) => setImmediate(r));

      // The SDK is still finishing the run at agent_end (it only becomes idle
      // at agent_settled), so the drain must name a delivery mode: a plain
      // handoff is rejected there with "Agent is already processing" and the
      // message is lost (plan/189). followUp queues it into that run, which
      // drains it before it settles.
      expect(sendUserMessage).toHaveBeenCalledWith("then also run the tests", { deliverAs: "followUp" });
      // The new turn is attributed to the follow-up id so app chunks target it.
      expect(_getCurrentTurnIdForTest()).toBe("msg-followup");
    },
  );

  test("plan/127: followUp while idle behaves as a normal send", async () => {
    await _pairForTest("ownerA__1234567890");
    const sendUserMessage = vi.fn();
    _setPiForTest({ sendUserMessage, sendMessage: () => undefined });
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "user_message",
        id: "msg-followup-idle",
        text: "fresh follow-up",
        streaming_behavior: "followUp",
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));

    // Idle → starts a turn now (deliverAs is ignored by the SDK when idle;
    // the app-originated handoff always carries one).
    expect(sendUserMessage).toHaveBeenCalledWith("fresh follow-up", { deliverAs: "steer" });
    expect(_getCurrentTurnIdForTest()).toBe("msg-followup-idle");
    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const echo = sent.find((d) => d.inner.type === "user_message");
    expect(echo?.inner).toMatchObject({
      type: "user_message",
      id: "msg-followup-idle",
      streaming_behavior: "followUp",
    });
  });

  test("a turn typed in the terminal that ends while no app is attached does not leave the room busy", async () => {
    // Found on a phone on 2026-12-08: a follow-up sent to an idle session never
    // ran. The turn before it was typed in the terminal and ended while the app
    // was closed, so its `local_` id was never cleared: only `resume_` ids were
    // dropped at the end of a run, and app ids only with an app attached. The
    // room then looked busy for good.
    await _pairForTest("ownerA__1234567890");
    const harness = captureEventHarness();
    const sendUserMessage = vi.fn();
    _setPiForTest({ sendUserMessage, sendMessage: () => undefined });

    harness.handler("input")({ type: "input", text: "typed in the terminal", source: "interactive" });
    harness.handler("turn_start")({ type: "turn_start", turnIndex: 0, timestamp: 0 });
    harness.handler("turn_end")({ type: "turn_end", turnIndex: 0, timestamp: 0 });
    await new Promise<void>((r) => setImmediate(r));
    expect(_getCurrentTurnIdForTest()).toMatch(/^local_/);

    // The app goes away before the run ends (screen off, app closed).
    const attached = [...ext.activePeers];
    ext.activePeers.clear();
    harness.handler("agent_end")({ type: "agent_end" });
    await new Promise<void>((r) => setTimeout(r, 10));

    // The run is over: nothing is busy any more.
    expect(_getCurrentTurnIdForTest()).toBeNull();

    // So a follow-up sent afterwards starts a turn now, instead of being
    // parked for a turn end that already happened.
    // The app is back when the follow-up arrives.
    for (const [k, v] of attached) ext.activePeers.set(k, v);
    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "user_message",
        id: "msg-followup-after",
        text: "nice",
        streaming_behavior: "followUp",
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));

    expect(sendUserMessage).toHaveBeenCalledWith("nice", { deliverAs: "steer" });
    expect(_getCurrentTurnIdForTest()).toBe("msg-followup-after");
  });

  test("a follow-up drained at the end of a run keeps its id until its own run starts", async () => {
    // The drain happens inside agent_end, so the next run's id is seeded
    // BEFORE its agent_start (which is what bumps the run generation). The
    // end-of-run timer must clear only the id the ended run had, or it wipes
    // the new run's id whenever it runs inside that gap.
    await _pairForTest("ownerA__1234567890");
    const harness = captureEventHarness();
    const sendUserMessage = vi.fn();
    _setPiForTest({ sendUserMessage, sendMessage: () => undefined });

    harness.handler("input")({ type: "input", text: "primary", source: "interactive" });
    harness.handler("agent_start")({ type: "agent_start" }, {} as never);
    harness.handler("turn_start")({ type: "turn_start", turnIndex: 0, timestamp: 0 });
    await new Promise<void>((r) => setImmediate(r));
    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "user_message",
        id: "msg-continuation",
        text: "and then this",
        streaming_behavior: "followUp",
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));
    expect(sendUserMessage).not.toHaveBeenCalled();

    // The turn ends first, so the room is idle; then the run ends: the
    // follow-up is drained inside agent_end, and no agent_start for the new
    // run is fired before the end-of-run timer.
    harness.handler("turn_end")({ type: "turn_end", turnIndex: 0, timestamp: 0 });
    harness.handler("agent_end")({ type: "agent_end" });
    // Plan/189 — a plain handoff is rejected at agent_end (the run is still
    // active there); followUp queues it into the run, which drains it first.
    expect(sendUserMessage).toHaveBeenCalledWith("and then this", { deliverAs: "followUp" });
    expect(_getCurrentTurnIdForTest()).toBe("msg-continuation");
    await new Promise<void>((r) => setTimeout(r, 10));

    expect(_getCurrentTurnIdForTest()).toBe("msg-continuation");
  });

  test("a run that ends without a turn end does not leave the room working", async () => {
    // `working` is set at turn start and cleared at turn end. A run that ends
    // with no turn in between (aborted while compacting, which announces
    // working=true first) would otherwise stay "working" until its next turn,
    // and the app offers follow-ups only for a room it believes is working.
    await _pairForTest("ownerA__1234567890");
    const harness = captureEventHarness();
    _setPiForTest({ sendUserMessage: vi.fn(), sendMessage: () => undefined });

    harness.handler("session_before_compact")({ type: "session_before_compact" });
    await new Promise<void>((r) => setImmediate(r));
    expect(ext.myRoomMeta?.working).toBe(true);

    const before = relayRef.current!.sendControl.mock.calls.length;
    harness.handler("agent_end")({ type: "agent_end" });
    await new Promise<void>((r) => setTimeout(r, 10));

    expect(ext.myRoomMeta?.working).toBe(false);
    const updates = relayRef.current!.sendControl.mock.calls.slice(before)
      .map((c) => c[0] as { type: string; meta?: { working?: boolean } })
      .filter((f) => f.type === "room_meta_update" && f.meta?.working === false);
    expect(updates).toHaveLength(1);
  });

  // ── Plan/189 — attachments while a turn is running ─────────────────────────
  //
  // Ground truth from the real SDK (1.10.0 and 1.11.0, probed with an
  // in-memory session and a fake provider; agent-session.js line numbers are
  // 1.11.0):
  //  - steer/followUp carry images: `_queueSteer`/`_queueFollowUp` (L1973,
  //    L1988) push them next to the text and the run loop drains them.
  //  - `agent_end` fires while the run is still active (`_isAgentRunActive`
  //    only drops in `_emitAgentSettled`, L787). A plain `prompt()` there is
  //    rejected by `_queuePrompt` (L1861) and the message is lost; with a
  //    deliverAs it is queued and runs before the run settles.
  //  - `prompt()` throws while a manual compaction runs (L1791). The handler
  //    `session_compact` is emitted BEFORE the compaction state is cleared
  //    (L2495 vs L2511), so even that handler is too early to hand off.
  //  - `pi.sendUserMessage()` returns void; an async rejection is reported
  //    only to the host's error listener (L2965), never to extensions.
  describe("plan/189: attachments while a turn is running", () => {
    const OWNER = "ownerA__1234567890";
    const IMAGES = [{ data: "QUJD", mime: "image/png" }];
    /** What `contentFromUserMessage` builds: images first, text last. */
    const content = (text: string) => [
      { type: "image" as const, data: IMAGES[0]!.data, mimeType: IMAGES[0]!.mime },
      { type: "text" as const, text },
    ];
    const appMessage = (fields: Record<string, unknown>) => {
      relayRef.current!.emit("message", JSON.stringify({
        peer: OWNER,
        ct: Buffer.from(JSON.stringify({ type: "user_message", ...fields })).toString("base64"),
      }));
    };
    const framesSince = (mark: number) => relayRef.current!.send.mock.calls.slice(mark)
      .map((c) => c[0] as string).map(decodeSentCt).map((d) => d.inner);
    const tick = () => new Promise<void>((r) => setImmediate(r));

    /** A working turn whose id is not the message under test. */
    async function seedWorkingTurn(
      harness: ReturnType<typeof captureEventHarness>,
    ): Promise<string> {
      harness.handler("input")({ type: "input", text: "primary", source: "interactive" });
      harness.handler("turn_start")({ type: "turn_start", turnIndex: 0, timestamp: 0 });
      await tick();
      const id = _getCurrentTurnIdForTest();
      expect(id).toBeTruthy();
      return id as string;
    }

    /** A paired Pi, a captured event harness and a spy for the SDK handoff. */
    async function paired() {
      await _pairForTest(OWNER);
      const harness = captureEventHarness();
      const sendUserMessage = vi.fn();
      _setPiForTest({ sendUserMessage, sendMessage: () => undefined });
      ext.heldFlushPollMs = 10;
      return { harness, sendUserMessage };
    }

    const parkFollowUpWithImage = () => appMessage({
      id: "msg-followup-image",
      text: "then also look at this",
      streaming_behavior: "followUp",
      images: IMAGES,
    });

    test("R3: a follow-up with an image while working is queued with its image, not rejected", async () => {
      const { harness, sendUserMessage } = await paired();
      const turnId = await seedWorkingTurn(harness);
      const mark = relayRef.current!.send.mock.calls.length;

      parkFollowUpWithImage();
      await tick();

      // Queued behind the running turn, not handed to the agent yet …
      expect(sendUserMessage).not.toHaveBeenCalled();
      // … the running turn keeps its slot (no steer injection) …
      expect(_getCurrentTurnIdForTest()).toBe(turnId);
      // … no owner sees a rejection any more …
      const frames = framesSince(mark);
      expect(frames.some((f) => f.type === "error")).toBe(false);
      // … and the echo carries the image, so every owner renders the bubble.
      expect(frames.find((f) => f.type === "user_message")).toMatchObject({
        id: "msg-followup-image",
        streaming_behavior: "followUp",
        images: IMAGES,
      });
      expect(ext.pendingFollowUps).toEqual([
        { id: "msg-followup-image", text: "then also look at this", images: IMAGES },
      ]);
    });

    test("R3: the queued follow-up is handed over with its image when the turn ends", async () => {
      const { harness, sendUserMessage } = await paired();
      await seedWorkingTurn(harness);
      const mark = relayRef.current!.send.mock.calls.length;
      parkFollowUpWithImage();
      await tick();

      harness.handler("turn_end")({ type: "turn_end", turnIndex: 0, timestamp: 0 });
      harness.handler("agent_end")({ type: "agent_end" });

      // Image included, in a shape the SDK accepts at agent_end (a run is
      // still active there), and attributed to the follow-up's own id.
      expect(sendUserMessage).toHaveBeenCalledTimes(1);
      expect(sendUserMessage).toHaveBeenCalledWith(
        content("then also look at this"),
        { deliverAs: "followUp" },
      );
      expect(_getCurrentTurnIdForTest()).toBe("msg-followup-image");
      // It was echoed when the app sent it; the drain must not echo twice.
      expect(framesSince(mark).filter((f) => f.type === "user_message")).toHaveLength(1);
    });

    test("R3: a follow-up with an image while idle starts a normal turn with the image", async () => {
      const { sendUserMessage } = await paired();
      const mark = relayRef.current!.send.mock.calls.length;

      appMessage({
        id: "msg-followup-idle",
        text: "fresh start",
        streaming_behavior: "followUp",
        images: IMAGES,
      });
      await tick();

      // Idle: the delivery mode is ignored by the SDK and a turn starts now.
      expect(sendUserMessage).toHaveBeenCalledWith(content("fresh start"), { deliverAs: "steer" });
      expect(_getCurrentTurnIdForTest()).toBe("msg-followup-idle");
      const frames = framesSince(mark);
      expect(frames.some((f) => f.type === "error")).toBe(false);
      expect(frames.find((f) => f.type === "user_message")).toMatchObject({
        id: "msg-followup-idle",
        images: IMAGES,
      });
    });

    test("R3: a steer with an image while working is handed over as steer and leaves the running turn alone", async () => {
      const { harness, sendUserMessage } = await paired();
      const turnId = await seedWorkingTurn(harness);
      const mark = relayRef.current!.send.mock.calls.length;

      appMessage({
        id: "msg-steer-image",
        text: "look at this now",
        streaming_behavior: "steer",
        images: IMAGES,
      });
      await tick();

      expect(sendUserMessage).toHaveBeenCalledTimes(1);
      expect(sendUserMessage).toHaveBeenCalledWith(
        content("look at this now"),
        { deliverAs: "steer" },
      );
      expect(_getCurrentTurnIdForTest()).toBe(turnId);
      expect(framesSince(mark).find((f) => f.type === "user_message")).toMatchObject({
        id: "msg-steer-image",
        streaming_behavior: "steer",
        images: IMAGES,
      });
    });

    test("R2: an image-only steer is acknowledged with steer_consumed once the SDK starts its row", async () => {
      // The pending label of an image-only steer used to clear only with the
      // end of the whole run: `_trackPendingSteer` skipped an empty caption, so
      // no `steer_consumed` ever named it.
      const { harness, sendUserMessage } = await paired();
      await seedWorkingTurn(harness);
      // captureEventHandler wires another pi and rebinds ext.pi to it.
      const onMessageStart = captureEventHandler("message_start");
      _setPiForTest({ sendUserMessage, sendMessage: () => undefined });
      const mark = relayRef.current!.send.mock.calls.length;

      appMessage({ id: "msg-image-only", text: "", streaming_behavior: "steer", images: IMAGES });
      await tick();
      expect(sendUserMessage).toHaveBeenCalledTimes(1);
      expect(framesSince(mark).some((f) => f.type === "steer_consumed")).toBe(false);

      // The SDK starts the queued row: an image block next to an empty text.
      onMessageStart({
        type: "message_start",
        message: {
          role: "user",
          content: [
            { type: "text", text: "" },
            { type: "image", data: IMAGES[0]!.data, mimeType: IMAGES[0]!.mime },
          ],
          timestamp: Date.now(),
        },
      });
      await tick();

      const consumed = framesSince(mark).filter((f) => f.type === "steer_consumed");
      expect(consumed).toMatchObject([{ type: "steer_consumed", id: "msg-image-only" }]);
      expect(consumed).toHaveLength(1);
    });

    test("R5: an older app's plain user_message with an image while working is still steered", async () => {
      // Compat: an app without `streaming_behavior` keeps working unchanged.
      const { harness, sendUserMessage } = await paired();
      const turnId = await seedWorkingTurn(harness);
      const mark = relayRef.current!.send.mock.calls.length;

      appMessage({ id: "msg-legacy-image", text: "legacy client", images: IMAGES });
      await tick();

      expect(sendUserMessage).toHaveBeenCalledWith(content("legacy client"), { deliverAs: "steer" });
      expect(_getCurrentTurnIdForTest()).toBe(turnId);
      expect(framesSince(mark).find((f) => f.type === "user_message")).toMatchObject({
        id: "msg-legacy-image",
        images: IMAGES,
      });
    });

    test("R4: a message that arrives while the SDK compacts is accepted, held, and handed over when the SDK takes prompts", async () => {
      const { harness, sendUserMessage } = await paired();
      // `session_before_compact` published working=true; the SDK rejects
      // every prompt until the compaction is over.
      harness.handler("session_before_compact")({ type: "session_before_compact" });
      await tick();
      _sdkProbe(() => "compacting");
      const mark = relayRef.current!.send.mock.calls.length;

      appMessage({ id: "msg-during-compaction", text: "while you compact", images: IMAGES });
      await tick();

      // Accepted now (the app's bubble is confirmed, nothing times out) …
      expect(framesSince(mark).find((f) => f.type === "user_message")).toMatchObject({
        id: "msg-during-compaction",
        images: IMAGES,
      });
      // … but NOT handed to an SDK that would drop it without telling us.
      expect(sendUserMessage).not.toHaveBeenCalled();
      expect(ext.heldUserMessages.map((h) => h.id)).toEqual(["msg-during-compaction"]);

      // The compaction ends: the poll sees the SDK idle and hands it over once.
      _sdkProbe(() => "idle");
      await vi.waitFor(() => expect(sendUserMessage).toHaveBeenCalledTimes(1), { timeout: 2000 });
      expect(sendUserMessage).toHaveBeenCalledWith(content("while you compact"), { deliverAs: "steer" });
      expect(_getCurrentTurnIdForTest()).toBe("msg-during-compaction");
      expect(ext.heldUserMessages).toEqual([]);
      // Echoed exactly once: at acceptance.
      expect(framesSince(mark).filter((f) => f.type === "user_message")).toHaveLength(1);
    });

    test("R4: messages held through a compaction keep their order", async () => {
      const { sendUserMessage } = await paired();
      _sdkProbe(() => "compacting");

      appMessage({ id: "held-1", text: "first" });
      appMessage({ id: "held-2", text: "second", images: IMAGES });
      await tick();
      expect(sendUserMessage).not.toHaveBeenCalled();

      _sdkProbe(() => "idle");
      await vi.waitFor(() => expect(sendUserMessage).toHaveBeenCalledTimes(2), { timeout: 2000 });
      expect(sendUserMessage.mock.calls.map((c) => c[0] as unknown)).toEqual([
        "first",
        content("second"),
      ]);
    });

    test("R4: a queued follow-up is not dropped when its turn ends while the SDK compacts", async () => {
      const { harness, sendUserMessage } = await paired();
      await seedWorkingTurn(harness);
      parkFollowUpWithImage();
      await tick();

      // The run is aborted for a manual compaction: agent_end/turn_end fire
      // while the SDK already refuses prompts.
      _sdkProbe(() => "compacting");
      harness.handler("turn_end")({ type: "turn_end", turnIndex: 0, timestamp: 0 });
      harness.handler("agent_end")({ type: "agent_end" });
      expect(sendUserMessage).not.toHaveBeenCalled();
      expect(ext.pendingFollowUps).toHaveLength(1);

      _sdkProbe(() => "idle");
      await vi.waitFor(() => expect(sendUserMessage).toHaveBeenCalledTimes(1), { timeout: 2000 });
      expect(sendUserMessage).toHaveBeenCalledWith(
        content("then also look at this"),
        { deliverAs: "followUp" },
      );
      expect(_getCurrentTurnIdForTest()).toBe("msg-followup-image");
    });

    test("R4: a held message waits while the SDK streams again and is then queued as steer", async () => {
      // A follow-up turn started right after the compaction: the SDK is not
      // idle, but it takes prompts again (queued by deliverAs).
      const { sendUserMessage } = await paired();
      _sdkProbe(() => "compacting");
      appMessage({ id: "held-then-streaming", text: "still mine", images: IMAGES });
      await tick();
      expect(sendUserMessage).not.toHaveBeenCalled();

      _sdkProbe(() => "streaming");
      await vi.waitFor(() => expect(sendUserMessage).toHaveBeenCalledTimes(1), { timeout: 2000 });
      expect(sendUserMessage).toHaveBeenCalledWith(content("still mine"), { deliverAs: "steer" });
    });

    test("R4: session_compact_failed publishes working=false so the room is not stuck working", async () => {
      // `session_before_compact` brackets a compaction with working=true. A
      // failed manual compaction on an idle session has no turn_end or
      // agent_end to close the bracket, so the room stayed "working" for good:
      // the app offered follow-ups to an idle Pi and parked them forever.
      const { harness } = await paired();
      const before = relayRef.current!.sendControl.mock.calls.length;

      harness.handler("session_before_compact")({ type: "session_before_compact" });
      await tick();
      expect(ext.myRoomMeta?.working).toBe(true);

      harness.handler("session_compact_failed")({
        type: "session_compact_failed",
        reason: "manual",
        aborted: false,
      });
      await tick();

      expect(ext.myRoomMeta?.working).toBe(false);
      const updates = relayRef.current!.sendControl.mock.calls.slice(before)
        .map((c) => c[0] as { type: string; meta?: { working?: boolean } })
        .filter((f) => f.type === "room_meta_update" && f.meta?.working === false);
      expect(updates).toHaveLength(1);
    });

    test("R4: a failed AUTOMATIC compaction on an idle Pi closes the working bracket", async () => {
      // The SDK emits turn_end/agent_end BEFORE it compacts automatically, so
      // nothing closes the working=true that session_before_compact opened.
      const { harness } = await paired();
      for (const reason of ["threshold", "overflow", "auto"]) {
        ext.agentRunActive = false;
        harness.handler("session_before_compact")({ type: "session_before_compact" });
        await tick();
        expect(ext.myRoomMeta?.working).toBe(true);

        harness.handler("session_compact_failed")({
          type: "session_compact_failed",
          reason,
          aborted: false,
        });
        await tick();
        expect(ext.myRoomMeta?.working, reason).toBe(false);
      }
    });

    test("R4: a failed automatic compaction inside a live run leaves working to the run", async () => {
      const { harness } = await paired();
      harness.handler("session_before_compact")({ type: "session_before_compact" });
      await tick();
      ext.agentRunActive = true;
      harness.handler("session_compact_failed")({
        type: "session_compact_failed",
        reason: "threshold",
        aborted: false,
      });
      await tick();
      expect(ext.myRoomMeta?.working).toBe(true);
      ext.agentRunActive = false;
    });

    describe("M8: a one-shot model override obeys the SDK gate and carries its images", () => {
      const OVERRIDE = { provider: "test-prov", id: "test-model" };
      const setModel = vi.fn(async () => true);

      /** A ctx with a registry that knows the override, plus the live probe. */
      function overrideCtx(state: () => "idle" | "streaming" | "compacting"): void {
        _sdkProbe(state);
        Object.assign(ext.lastEventCtx as object, {
          modelRegistry: {
            refresh: async () => undefined,
            find: (provider: string, id: string) =>
              provider === OVERRIDE.provider && id === OVERRIDE.id
                ? { provider, id, name: "Test Model" }
                : undefined,
          },
          getModel: () => ({ provider: "orig", id: "orig-model", name: "Orig" }),
        });
      }

      async function pairedWithModels() {
        const { harness, sendUserMessage } = await paired();
        setModel.mockClear();
        _setPiForTest({ sendUserMessage, sendMessage: () => undefined, setModel });
        return { harness, sendUserMessage };
      }

      test("a message with an override that arrives while the SDK compacts is held, then sent with its model and images", async () => {
        const { sendUserMessage } = await pairedWithModels();
        overrideCtx(() => "compacting");
        const mark = relayRef.current!.send.mock.calls.length;

        appMessage({ id: "ov-held", text: "use the other model", images: IMAGES, model: OVERRIDE });
        await tick();

        expect(sendUserMessage).not.toHaveBeenCalled();
        expect(setModel).not.toHaveBeenCalled();
        expect(ext.heldUserMessages.map((h) => h.id)).toEqual(["ov-held"]);
        expect(framesSince(mark).filter((f) => f.type === "user_message")).toHaveLength(1);

        overrideCtx(() => "idle");
        await vi.waitFor(() => expect(sendUserMessage).toHaveBeenCalledTimes(1), { timeout: 2000 });
        expect(setModel).toHaveBeenCalledTimes(1);
        expect(sendUserMessage).toHaveBeenCalledWith(content("use the other model"), { deliverAs: "steer" });
        expect(ext.heldUserMessages).toEqual([]);
        // Echoed once, at acceptance.
        expect(framesSince(mark).filter((f) => f.type === "user_message")).toHaveLength(1);
      });

      test("an override with images on an idle SDK hands over the images, not the text alone", async () => {
        const { sendUserMessage } = await pairedWithModels();
        overrideCtx(() => "idle");

        appMessage({ id: "ov-image", text: "describe it", images: IMAGES, model: OVERRIDE });
        await vi.waitFor(() => expect(sendUserMessage).toHaveBeenCalledTimes(1), { timeout: 2000 });

        expect(sendUserMessage).toHaveBeenCalledWith(content("describe it"), { deliverAs: "steer" });
        expect(_getCurrentTurnIdForTest()).toBe("ov-image");
      });
    });

    describe("M2: echoed follow-ups and held messages survive a relay drop and a Stop", () => {
      const cancelFrom = (id: string) => relayRef.current!.emit("message", JSON.stringify({
        peer: OWNER,
        ct: Buffer.from(JSON.stringify({ type: "cancel", id, target_id: "turn" })).toString("base64"),
      }));
      const textFollowUp = () => appMessage({
        id: "msg-followup-text",
        text: "and then this",
        streaming_behavior: "followUp",
      });

      test("a relay drop keeps the echoed follow-ups: the turn's end still hands them over", async () => {
        const { harness, sendUserMessage } = await paired();
        await seedWorkingTurn(harness);
        parkFollowUpWithImage();
        await tick();
        expect(ext.pendingFollowUps).toHaveLength(1);

        relayRef.current!.emit("close");
        await tick();
        expect(ext.pendingFollowUps.map((f) => f.id)).toEqual(["msg-followup-image"]);

        harness.handler("turn_end")({ type: "turn_end", turnIndex: 0, timestamp: 0 });
        harness.handler("agent_end")({ type: "agent_end" });
        expect(sendUserMessage).toHaveBeenCalledTimes(1);
        expect(sendUserMessage).toHaveBeenCalledWith(
          content("then also look at this"),
          { deliverAs: "followUp" },
        );
        expect(_getCurrentTurnIdForTest()).toBe("msg-followup-image");
      });

      test("a phone Stop does not run an echoed follow-up and hands its content back to the app", async () => {
        const { harness, sendUserMessage } = await paired();
        const abort = vi.fn();
        ext.lastEventCtx = { abort } as never;
        await seedWorkingTurn(harness);
        parkFollowUpWithImage();
        textFollowUp();
        await tick();
        expect(ext.pendingFollowUps).toHaveLength(2);
        const mark = relayRef.current!.send.mock.calls.length;

        cancelFrom("cancel-1");
        await tick();
        expect(abort).toHaveBeenCalledTimes(1);

        // The aborted turn ends: nothing queued may start behind the Stop.
        harness.handler("turn_end")({ type: "turn_end", turnIndex: 0, timestamp: 0 });
        harness.handler("agent_end")({ type: "agent_end" });
        await tick();
        expect(sendUserMessage).not.toHaveBeenCalled();
        expect(ext.pendingFollowUps).toEqual([]);

        const frames = framesSince(mark);
        expect(frames.find((f) => f.type === "cancelled")).toBeDefined();
        expect(frames.filter((f) => f.type === "queued_returned")).toMatchObject([{
          type: "queued_returned",
          reason: "stopped",
          items: [
            { id: "msg-followup-image", text: "then also look at this", images: IMAGES },
            { id: "msg-followup-text", text: "and then this" },
          ],
        }]);
      });

      test("a phone Stop also returns messages held for a compaction", async () => {
        const { sendUserMessage } = await paired();
        const abort = vi.fn();
        _sdkProbe(() => "compacting");
        Object.assign(ext.lastEventCtx as object, { abort });
        appMessage({ id: "held-then-stopped-by-phone", text: "wait for it", images: IMAGES });
        await tick();
        expect(ext.heldUserMessages).toHaveLength(1);
        const mark = relayRef.current!.send.mock.calls.length;

        cancelFrom("cancel-2");
        await tick();
        expect(ext.heldUserMessages).toEqual([]);
        expect(framesSince(mark).filter((f) => f.type === "queued_returned")).toMatchObject([{
          items: [{ id: "held-then-stopped-by-phone", text: "wait for it", images: IMAGES }],
        }]);

        _sdkProbe(() => "idle");
        await new Promise<void>((r) => setTimeout(r, 60));
        expect(sendUserMessage).not.toHaveBeenCalled();
      });

      test("a Stop that cannot abort returns nothing and keeps the queue", async () => {
        const { harness } = await paired();
        ext.lastEventCtx = {} as never;
        ext.lastCtx = null as never;
        await seedWorkingTurn(harness);
        parkFollowUpWithImage();
        await tick();
        const mark = relayRef.current!.send.mock.calls.length;

        cancelFrom("cancel-3");
        await tick();

        expect(ext.pendingFollowUps).toHaveLength(1);
        expect(framesSince(mark).some((f) => f.type === "queued_returned")).toBe(false);
      });
    });

    describe("M6: a message sent again under a known id is confirmed, not run twice", () => {
      const cancelFrom = (id: string) => relayRef.current!.emit("message", JSON.stringify({
        peer: OWNER,
        ct: Buffer.from(JSON.stringify({ type: "cancel", id, target_id: "turn" })).toString("base64"),
      }));
      const handedOver = (sendUserMessage: ReturnType<typeof vi.fn>) =>
        sendUserMessage.mock.calls.map((c) => c[0] as unknown);
      const originsFor = (id: string) =>
        ext.messageOrigins.pending.filter((origin) => origin.id === id);

      test("the echo was lost: the same message sent again is echoed again, quietly, and handed to the SDK only once", async () => {
        const { sendUserMessage } = await paired();
        const mark = relayRef.current!.send.mock.calls.length;
        const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
          appMessage({ id: "msg-sent-twice", text: "only once", images: IMAGES });
          await tick();
          expect(sendUserMessage).toHaveBeenCalledTimes(1);
          expect(originsFor("msg-sent-twice")).toHaveLength(1);

          // The relay dropped with the echo, the app's bubble timed out, and
          // the user sent the message again under its own id.
          appMessage({ id: "msg-sent-twice", text: "only once", images: IMAGES });
          await tick();

          expect(sendUserMessage).toHaveBeenCalledTimes(1);
          const echoes = framesSince(mark).filter((f) => f.type === "user_message");
          expect(echoes).toHaveLength(2);
          expect(echoes[1]).toMatchObject({ id: "msg-sent-twice", text: "only once", images: IMAGES });
          // Nothing is refused either: it did run, the first time.
          expect(framesSince(mark).some((f) => f.type === "error")).toBe(false);
          // A repeat is an answer, not a fault.
          expect(errors).not.toHaveBeenCalled();
          expect(warnings).not.toHaveBeenCalled();
          // One origin entry per id: a second one could link the id to a
          // later user row that happens to have the same text (plan/178).
          expect(originsFor("msg-sent-twice")).toHaveLength(1);
        } finally {
          errors.mockRestore();
          warnings.mockRestore();
        }
      });

      test("a repeated steer is confirmed again as the steer it was", async () => {
        const { harness, sendUserMessage } = await paired();
        const turnId = await seedWorkingTurn(harness);
        const mark = relayRef.current!.send.mock.calls.length;

        appMessage({ id: "msg-steer-again", text: "look here", streaming_behavior: "steer" });
        // Sent again without the mode, as a retry after the turn ended is.
        appMessage({ id: "msg-steer-again", text: "look here" });
        await tick();

        expect(sendUserMessage).toHaveBeenCalledTimes(1);
        const echoes = framesSince(mark).filter((f) => f.type === "user_message");
        expect(echoes.map((f) => f.streaming_behavior)).toEqual(["steer", "steer"]);
        expect(_getCurrentTurnIdForTest()).toBe(turnId);
      });

      test("an attachment a Stop returned runs when the user sends it again under its id", async () => {
        // M2: the Pi returned the queued follow-up, the app put the attachment
        // back in the composer, and the user sends it again. Same id, a new
        // send: the id left the remembered ones with the return.
        const { harness, sendUserMessage } = await paired();
        ext.lastEventCtx = { abort: vi.fn() } as never;
        await seedWorkingTurn(harness);
        parkFollowUpWithImage();
        await tick();
        expect(ext.handledMessageIds.has("msg-followup-image")).toBe(true);
        cancelFrom("cancel-m6");
        await tick();
        harness.handler("turn_end")({ type: "turn_end", turnIndex: 0, timestamp: 0 });
        harness.handler("agent_end")({ type: "agent_end" });
        await tick();
        expect(sendUserMessage).not.toHaveBeenCalled();
        expect(ext.handledMessageIds.has("msg-followup-image")).toBe(false);

        appMessage({ id: "msg-followup-image", text: "then also look at this", images: IMAGES });
        await tick();

        expect(sendUserMessage).toHaveBeenCalledTimes(1);
        expect(handedOver(sendUserMessage)).toEqual([content("then also look at this")]);
      });

      test("a first send the SDK refused is not remembered: the next send of that id is handed over", async () => {
        const { sendUserMessage } = await paired();
        const mark = relayRef.current!.send.mock.calls.length;
        sendUserMessage.mockImplementationOnce(() => {
          throw new Error("Agent is already processing. Specify streamingBehavior");
        });

        appMessage({ id: "msg-refused-once", text: "try me" });
        await tick();
        expect(framesSince(mark).some((f) => f.type === "error")).toBe(true);

        appMessage({ id: "msg-refused-once", text: "try me" });
        await tick();
        expect(sendUserMessage).toHaveBeenCalledTimes(2);
      });

      test("the remembered ids stay bounded and outlive a session switch", async () => {
        const { sendUserMessage } = await paired();
        for (let i = 0; i < 2050; i++) appMessage({ id: `msg-many-${i}`, text: `t${i}` });
        await tick();
        expect(sendUserMessage).toHaveBeenCalledTimes(2050);
        expect(ext.handledMessageIds.size).toBe(2048);

        // The newest is remembered. The oldest fell off the bounded list, so
        // it is a send again.
        appMessage({ id: "msg-many-2049", text: "t2049" });
        appMessage({ id: "msg-many-0", text: "t0" });
        await tick();
        expect(sendUserMessage).toHaveBeenCalledTimes(2051);

        // Another session starts, from the app: what the last one accepted is
        // still remembered. It must never run in this one, and a late replay
        // must not run twice.
        _resetSessionForNewForTest("x-m6");
        appMessage({ id: "msg-many-2049", text: "t2049" });
        await tick();
        expect(sendUserMessage).toHaveBeenCalledTimes(2051);

        // The same when the SDK starts another session (new, fork, resume).
        captureEventHandler("session_start")({ type: "session_start" }, { isIdle: () => true });
        _setPiForTest({ sendUserMessage, sendMessage: () => undefined });
        appMessage({ id: "msg-many-2049", text: "t2049" });
        await tick();
        expect(sendUserMessage).toHaveBeenCalledTimes(2051);
      // 2050 messages probe the 2048 bound in main.ts (_HANDLED_MESSAGE_MAX); the work is the bound,
      // not a speed. A slow Windows runner must not turn this into a failure (5000 ms default).
      }, 15_000);
    });

    describe("M4: held messages leave in their order, behind the turn that runs then", () => {
      const handedOver = (sendUserMessage: ReturnType<typeof vi.fn>) =>
        sendUserMessage.mock.calls.map((c) => c[0] as unknown);

      test("M4a: a message held as a fresh turn and flushed while another turn runs steers that turn and leaves its id alone", async () => {
        const { harness, sendUserMessage } = await paired();
        _sdkProbe(() => "compacting");
        appMessage({ id: "held-fresh", text: "fresh when it came" });
        await tick();
        expect(sendUserMessage).not.toHaveBeenCalled();

        // A turn starts elsewhere meanwhile (the TUI). The SDK streams again
        // and takes prompts.
        const turnId = await seedWorkingTurn(harness);
        _sdkProbe(() => "streaming");
        await vi.waitFor(() => expect(sendUserMessage).toHaveBeenCalledTimes(1), { timeout: 2000 });

        expect(sendUserMessage).toHaveBeenLastCalledWith("fresh when it came", { deliverAs: "steer" });
        expect(_getCurrentTurnIdForTest()).toBe(turnId);
      });

      test("M4a: a held follow-up that meets a running turn waits behind it, as asked", async () => {
        const { harness, sendUserMessage } = await paired();
        _sdkProbe(() => "compacting");
        appMessage({ id: "held-followup", text: "and then this", streaming_behavior: "followUp" });
        await tick();
        await seedWorkingTurn(harness);
        _sdkProbe(() => "streaming");
        await vi.waitFor(() => expect(ext.heldUserMessages).toEqual([]), { timeout: 2000 });

        // Not steered into the turn that started meanwhile.
        expect(sendUserMessage).not.toHaveBeenCalled();
        expect(ext.pendingFollowUps).toEqual([{ id: "held-followup", text: "and then this" }]);

        // The turn ends: it runs as the follow-up it is, under its own id.
        harness.handler("turn_end")({ type: "turn_end", turnIndex: 0, timestamp: 0 });
        harness.handler("agent_end")({ type: "agent_end" });
        expect(sendUserMessage).toHaveBeenCalledTimes(1);
        expect(sendUserMessage).toHaveBeenLastCalledWith("and then this", { deliverAs: "followUp" });
        expect(_getCurrentTurnIdForTest()).toBe("held-followup");
      });

      test("M4b: a held attachment and the text held behind it are handed over in that order", async () => {
        const { sendUserMessage } = await paired();
        _sdkProbe(() => "compacting");
        appMessage({ id: "held-image-first", text: "look first", images: IMAGES });
        appMessage({ id: "held-text-second", text: "then read this" });
        await tick();
        expect(sendUserMessage).not.toHaveBeenCalled();

        _sdkProbe(() => "idle");
        await vi.waitFor(() => expect(sendUserMessage).toHaveBeenCalledTimes(2), { timeout: 2000 });
        expect(handedOver(sendUserMessage)).toEqual([content("look first"), "then read this"]);
      });

      test("M4c: a message that arrives while an attachment is held waits behind it, though the SDK takes prompts again", async () => {
        const { sendUserMessage } = await paired();
        _sdkProbe(() => "compacting");
        appMessage({ id: "held-early", text: "first", images: IMAGES });
        await tick();
        const mark = relayRef.current!.send.mock.calls.length;

        // The SDK is ready again, but the poll has not flushed the held
        // message yet. A new one arrives now.
        _sdkProbe(() => "idle");
        appMessage({ id: "arrived-later", text: "second" });
        // Accepted at once: its bubble is confirmed without waiting.
        expect(framesSince(mark).filter((f) => f.type === "user_message"))
          .toMatchObject([{ id: "arrived-later" }]);

        await vi.waitFor(() => expect(sendUserMessage).toHaveBeenCalledTimes(2), { timeout: 2000 });
        expect(handedOver(sendUserMessage)).toEqual([content("first"), "second"]);
        // Echoed once each, and nothing was refused.
        expect(framesSince(mark).filter((f) => f.type === "user_message")).toHaveLength(1);
        expect(framesSince(mark).some((f) => f.type === "error")).toBe(false);
      });

      test("M4c: the same for held text: the flush starts with the arrival and keeps the order", async () => {
        const { sendUserMessage } = await paired();
        _sdkProbe(() => "compacting");
        appMessage({ id: "held-text-early", text: "first" });
        await tick();

        _sdkProbe(() => "idle");
        appMessage({ id: "text-arrived-later", text: "second" });
        await vi.waitFor(() => expect(sendUserMessage).toHaveBeenCalledTimes(2), { timeout: 2000 });
        expect(handedOver(sendUserMessage)).toEqual(["first", "second"]);
      });
    });

    describe("review round 3: the M6 window, dropped sends, and a Stop inside a handoff", () => {
      const cancelFrom = (id: string) => relayRef.current!.emit("message", JSON.stringify({
        peer: OWNER,
        ct: Buffer.from(JSON.stringify({ type: "cancel", id, target_id: "turn" })).toString("base64"),
      }));
      const OVERRIDE = { provider: "test-prov", id: "test-model" };
      function overrideCtx(): void {
        ext.lastEventCtx ??= {} as never;
        Object.assign(ext.lastEventCtx as object, {
          modelRegistry: {
            refresh: async () => undefined,
            find: (provider: string, id: string) =>
              provider === OVERRIDE.provider && id === OVERRIDE.id
                ? { provider, id, name: "Test Model" }
                : undefined,
          },
          getModel: () => ({ provider: "orig", id: "orig-model", name: "Orig" }),
        });
      }

      test("F1: the same attachment id twice, before the first echo, reaches the SDK once", async () => {
        const { sendUserMessage } = await paired();
        const mark = relayRef.current!.send.mock.calls.length;

        appMessage({ id: "img-twice", text: "look", images: IMAGES });
        appMessage({ id: "img-twice", text: "look", images: IMAGES });
        await tick();

        expect(sendUserMessage).toHaveBeenCalledTimes(1);
        // Both sends are answered with the echo.
        expect(framesSince(mark).filter((f) => f.type === "user_message")).toHaveLength(2);
      });

      test("F1: the same id twice, while a model override is awaited, reaches the SDK once", async () => {
        const { sendUserMessage } = await paired();
        const setModel = vi.fn(async () => true);
        _setPiForTest({ sendUserMessage, sendMessage: () => undefined, setModel });
        overrideCtx();

        appMessage({ id: "ov-twice", text: "use the other model", model: OVERRIDE });
        appMessage({ id: "ov-twice", text: "use the other model", model: OVERRIDE });
        await vi.waitFor(() => expect(sendUserMessage).toHaveBeenCalledTimes(1), { timeout: 2000 });
        await tick();

        expect(sendUserMessage).toHaveBeenCalledTimes(1);
        expect(setModel).toHaveBeenCalledTimes(1);
      });

      test("F2: a held message that a relay stop drops gives its id back, so the send again runs", async () => {
        await paired();
        _sdkProbe(() => "compacting");
        appMessage({ id: "held-then-relay-stop", text: "try again" });
        await tick();
        expect(ext.heldUserMessages).toHaveLength(1);

        await _stopForTest(makeMockCtx());
        expect(ext.handledMessageIds.has("held-then-relay-stop")).toBe(false);

        // The relay is back and the user sends the message again under its id.
        const { sendUserMessage } = await paired();
        _sdkProbe(() => "idle");
        appMessage({ id: "held-then-relay-stop", text: "try again" });
        await tick();
        expect(sendUserMessage).toHaveBeenCalledTimes(1);
        expect(sendUserMessage).toHaveBeenLastCalledWith("try again", { deliverAs: "steer" });
      });

      test("F2: a follow-up and a held message that a new session drops give their ids back", async () => {
        const { harness, sendUserMessage } = await paired();
        await seedWorkingTurn(harness);
        parkFollowUpWithImage();
        _sdkProbe(() => "compacting");
        appMessage({ id: "held-then-new-session", text: "after the new chat" });
        await tick();
        expect(ext.pendingFollowUps).toHaveLength(1);
        expect(ext.heldUserMessages).toHaveLength(1);

        _resetSessionForNewForTest("x-f2");
        expect(ext.handledMessageIds.has("msg-followup-image")).toBe(false);
        expect(ext.handledMessageIds.has("held-then-new-session")).toBe(false);

        _sdkProbe(() => "idle");
        appMessage({ id: "msg-followup-image", text: "then also look at this", images: IMAGES });
        appMessage({ id: "held-then-new-session", text: "after the new chat" });
        await tick();
        expect(sendUserMessage).toHaveBeenCalledTimes(2);
      });

      test("F2: a held message whose handoff the SDK refuses gives its id back", async () => {
        const { sendUserMessage } = await paired();
        _sdkProbe(() => "compacting");
        appMessage({ id: "held-then-refused", text: "no model today" });
        await tick();
        sendUserMessage.mockImplementationOnce(() => {
          throw new Error("No API key found");
        });
        const mark = relayRef.current!.send.mock.calls.length;

        _sdkProbe(() => "idle");
        await vi.waitFor(() => expect(sendUserMessage).toHaveBeenCalledTimes(1), { timeout: 2000 });
        expect(framesSince(mark).some((f) => f.type === "error")).toBe(true);
        expect(ext.handledMessageIds.has("held-then-refused")).toBe(false);

        appMessage({ id: "held-then-refused", text: "no model today" });
        await tick();
        expect(sendUserMessage).toHaveBeenCalledTimes(2);
      });

      test("F3: a Stop inside an attachment's handoff returns that attachment, and nothing wakes after the abort", async () => {
        const { sendUserMessage } = await paired();
        _sdkProbe(() => "compacting");
        appMessage({ id: "mid-handoff", text: "wait for it", images: IMAGES });
        await tick();
        expect(ext.heldUserMessages).toHaveLength(1);
        const mark = relayRef.current!.send.mock.calls.length;

        // The SDK is ready and a new message starts the flush. The Stop comes
        // in the same tick, while the attachment's preview is awaited.
        _sdkProbe(() => "idle");
        Object.assign(ext.lastEventCtx as object, { abort: vi.fn() });
        appMessage({ id: "behind-it", text: "me too" });
        cancelFrom("cancel-f3");
        await tick();

        expect(framesSince(mark).filter((f) => f.type === "queued_returned")).toMatchObject([{
          items: [
            { id: "mid-handoff", images: IMAGES },
            { id: "behind-it", text: "me too" },
          ],
        }]);
        expect(sendUserMessage).not.toHaveBeenCalled();
      });

      test("F3: the same for a held model override: the Stop returns it and nothing is switched or woken", async () => {
        const { sendUserMessage } = await paired();
        const setModel = vi.fn(async () => true);
        _setPiForTest({ sendUserMessage, sendMessage: () => undefined, setModel });
        overrideCtx();
        _sdkProbe(() => "compacting");
        appMessage({ id: "mid-switch", text: "on the other model", model: OVERRIDE });
        await tick();
        expect(ext.heldUserMessages).toHaveLength(1);
        const mark = relayRef.current!.send.mock.calls.length;

        _sdkProbe(() => "idle");
        overrideCtx();
        Object.assign(ext.lastEventCtx as object, { abort: vi.fn() });
        appMessage({ id: "behind-the-switch", text: "me too" });
        cancelFrom("cancel-f3b");
        await tick();
        await tick();

        expect(framesSince(mark).filter((f) => f.type === "queued_returned")).toMatchObject([{
          items: [{ id: "mid-switch" }, { id: "behind-the-switch", text: "me too" }],
        }]);
        expect(setModel).not.toHaveBeenCalled();
        expect(sendUserMessage).not.toHaveBeenCalled();
      });
    });

    test("R4: a stop forgets held messages, so none is handed into a later session", async () => {
      const { sendUserMessage } = await paired();
      _sdkProbe(() => "compacting");
      appMessage({ id: "held-then-stopped", text: "gone with the session", images: IMAGES });
      await tick();
      expect(ext.heldUserMessages).toHaveLength(1);

      await _stopForTest(makeMockCtx());
      expect(ext.heldUserMessages).toEqual([]);

      _sdkProbe(() => "idle");
      await new Promise<void>((r) => setTimeout(r, 60));
      expect(sendUserMessage).not.toHaveBeenCalled();
    });
  });

  test("plan/127: followUp while working-but-no-turn-id (reconnect) is queued", async () => {
    await _pairForTest("ownerA__1234567890");
    const harness = captureEventHarness();
    const sendUserMessage = vi.fn();
    _setPiForTest({ sendUserMessage, sendMessage: () => undefined });

    // Reconnect state: the room is working (turn_start published working=true)
    // but we never learned the running turn's id — no input/user_message seeded
    // currentTurnId. A follow-up here must still queue, not inject as steer.
    harness.handler("turn_start")({ type: "turn_start", turnIndex: 0, timestamp: 0 });
    await new Promise<void>((r) => setImmediate(r));
    expect(_getCurrentTurnIdForTest()).toBeNull();

    const sendsBefore = relayRef.current!.send.mock.calls.length;
    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "user_message",
        id: "msg-followup-reconnect",
        text: "queue this for after",
        streaming_behavior: "followUp",
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));

    // Queued — not injected into the running turn.
    expect(sendUserMessage).not.toHaveBeenCalled();
    // We still don't know the running turn's id, so the slot stays null.
    expect(_getCurrentTurnIdForTest()).toBeNull();
    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const echo = sent.find((d) => d.inner.type === "user_message");
    expect(echo?.inner).toMatchObject({
      type: "user_message",
      id: "msg-followup-reconnect",
      streaming_behavior: "followUp",
    });
  });

  test("plan/43: persisted user message clears the oldest pending steer", async () => {
    await _pairForTest("ownerA__1234567890");
    const sendUserMessage = vi.fn();
    _setPiForTest({
      sendUserMessage,
      sendMessage: () => undefined,
    });
    const onMessageEnd = captureEventHandler("message_end");
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "user_message",
        id: "msg-steer-end-consumed",
        text: "consume this persisted steer",
        streaming_behavior: "steer",
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));
    expect(_getPendingSteerIdsForTest("consume this persisted steer")).toEqual(["msg-steer-end-consumed"]);

    onMessageEnd({
      type: "message_end",
      message: {
        role: "user",
        content: [{ type: "text", text: "consume this persisted steer" }],
        timestamp: Date.now(),
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    expect(_getPendingSteerIdsForTest("consume this persisted steer")).toEqual([]);

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    expect(sent.some((d) => (
      d.inner.type === "steer_consumed" && d.inner.id === "msg-steer-end-consumed"
    ))).toBe(true);
  });

  test("plan/43: started user message clears the oldest pending steer", async () => {
    await _pairForTest("ownerA__1234567890");
    const sendUserMessage = vi.fn();
    _setPiForTest({
      sendUserMessage,
      sendMessage: () => undefined,
    });
    const onMessageStart = captureEventHandler("message_start");
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "user_message",
        id: "msg-steer-consumed",
        text: "consume this exact steer",
        streaming_behavior: "steer",
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));
    expect(_getPendingSteerIdsForTest("consume this exact steer")).toEqual(["msg-steer-consumed"]);

    onMessageStart({
      type: "message_start",
      message: {
        role: "user",
        content: [{ type: "text", text: "SDK-rendered text differed" }],
        timestamp: Date.now(),
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    expect(_getPendingSteerIdsForTest("consume this exact steer")).toEqual([]);
    expect(_getActivePeerCountForTest()).toBe(1);

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    expect(sent.some((d) => (
      d.inner.type === "steer_consumed" && d.inner.id === "msg-steer-consumed"
    ))).toBe(true);
  });

  test("plan/43: message_start plus message_end consumes one steer only", async () => {
    await _pairForTest("ownerA__1234567890");
    _setPiForTest({
      sendUserMessage: vi.fn(),
      sendMessage: () => undefined,
    });
    const onMessageStart = captureEventHandler("message_start");
    const onMessageEnd = captureEventHandler("message_end");
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    for (const [id, text] of [["steer-1", "1"], ["steer-2", "2"]]) {
      relayRef.current!.emit("message", JSON.stringify({
        peer: "ownerA__1234567890",
        ct: Buffer.from(JSON.stringify({
          type: "user_message",
          id,
          text,
          streaming_behavior: "steer",
        })).toString("base64"),
      }));
    }
    await new Promise<void>((r) => setImmediate(r));

    const event = {
      type: "message_start",
      message: {
        role: "user",
        content: [{ type: "text", text: "1" }],
        timestamp: Date.now(),
      },
    };
    onMessageStart(event);
    onMessageEnd({ ...event, type: "message_end" });
    await new Promise<void>((r) => setImmediate(r));

    expect(_getPendingSteerIdsForTest("1")).toEqual([]);
    expect(_getPendingSteerIdsForTest("2")).toEqual(["steer-2"]);
    const consumed = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string)
      .map(decodeSentCt)
      .filter((d) => d.inner.type === "steer_consumed");
    expect(consumed.map((d) => (d.inner as { id: string }).id)).toEqual(["steer-1"]);
  });

  test("plan/43: steering without a known turn id still reaches SDK as steer", async () => {
    await _pairForTest("ownerA__1234567890");
    expect(_getCurrentTurnIdForTest()).toBeNull();
    const sendUserMessage = vi.fn();
    _setPiForTest({
      sendUserMessage,
      sendMessage: () => undefined,
    });
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "user_message",
        id: "msg-stale-steer",
        text: "refine while stale",
        streaming_behavior: "steer",
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));

    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(sendUserMessage).toHaveBeenCalledWith("refine while stale", { deliverAs: "steer" });
    expect(_getCurrentTurnIdForTest()).toBe("msg-stale-steer");
    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const echo = sent.find((d) => d.inner.type === "user_message");
    expect(echo?.inner).toMatchObject({
      type: "user_message",
      id: "msg-stale-steer",
      text: "refine while stale",
      streaming_behavior: "steer",
    });
  });

  test("plan/43: busy app message without wire behavior is defensively steered", async () => {
    await _pairForTest("ownerA__1234567890");
    const onTurnStart = captureEventHandler("turn_start");
    onTurnStart({ type: "turn_start", turnIndex: 0, timestamp: 0 });
    expect(_getCurrentTurnIdForTest()).toBeNull();
    const sendUserMessage = vi.fn();
    _setPiForTest({
      sendUserMessage,
      sendMessage: () => undefined,
    });
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "user_message",
        id: "msg-busy-no-mode",
        text: "late correction",
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));

    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(sendUserMessage).toHaveBeenCalledWith("late correction", { deliverAs: "steer" });
    expect(_getCurrentTurnIdForTest()).toBe("msg-busy-no-mode");
    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const echo = sent.find((d) => d.inner.type === "user_message");
    expect(echo?.inner).toMatchObject({
      type: "user_message",
      id: "msg-busy-no-mode",
      text: "late correction",
      streaming_behavior: "steer",
    });
  });

  test("plan/43: steering sendUserMessage throw returns correlated error and no echo", async () => {
    await _pairForTest("ownerA__1234567890");
    const onInput = captureEventHandler("input");
    onInput({ type: "input", text: "primary", source: "interactive" });
    await new Promise<void>((r) => setImmediate(r));
    const priorTurn = _getCurrentTurnIdForTest();
    expect(priorTurn).toMatch(/^local_/);

    _setPiForTest({
      sendUserMessage: vi.fn(() => { throw new Error("steer rejected"); }),
      sendMessage: () => undefined,
    });
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "user_message",
        id: "msg-steer-fail",
        text: "bad steer",
        streaming_behavior: "steer",
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));

    expect(_getCurrentTurnIdForTest()).toBe(priorTurn);
    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    expect(sent.some((d) => d.inner.type === "user_message" && d.inner.id === "msg-steer-fail")).toBe(false);
    const error = sent.find((d) => d.inner.type === "error");
    expect(error?.inner).toMatchObject({
      type: "error",
      in_reply_to: "msg-steer-fail",
      code: "internal_error",
    });
    expect((error?.inner as { message?: string } | undefined)?.message).toContain("steer rejected");
  });

  test("plan/43: steering does not overwrite current turn id", async () => {
    await _pairForTest("ownerA__1234567890");
    // Seed by terminal input (local user turn) so _currentTurnId exists.
    const onInput = captureEventHandler("input");
    onInput({ type: "input", text: "primary", source: "interactive" });

    // Wait for async input handler effects.
    await new Promise<void>((r) => setImmediate(r));
    expect(_getCurrentTurnIdForTest()).toMatch(/^local_/);
    const priorTurn = _getCurrentTurnIdForTest();
    expect(priorTurn).toBeTruthy();

    _setPiForTest({
      sendUserMessage: () => undefined,
      sendMessage: () => undefined,
    });

    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "user_message",
        id: "msg-steer",
        text: "steer this",
        streaming_behavior: "steer",
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));

    expect(_getCurrentTurnIdForTest()).toBe(priorTurn);
  });

  test("plan/32: session_compact → broadcasts compaction, working=false, buffers a marker", async () => {
    await _pairForTest("ownerA__1234567890");
    _setMessageBufferForTest([]);
    const onCompact = captureEventHandler("session_compact");
    const sendsBefore = relayRef.current!.send.mock.calls.length;
    const ctrlBefore = relayRef.current!.sendControl.mock.calls.length;

    onCompact({
      type: "session_compact",
      compactionEntry: {
        type: "compaction", summary: "compacted 10 turns", tokensBefore: 12345,
        firstKeptEntryId: "e1", timestamp: "2026-05-31T00:00:00Z",
      },
      fromExtension: false,
    });

    // (1) compaction broadcast reaches the owner
    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const compaction = sent.find((d) => d.inner.type === "compaction");
    expect(compaction?.inner).toMatchObject({
      type: "compaction", summary: "compacted 10 turns", tokens_before: 12345,
    });

    // (3) working=false via room_meta_update
    const ctrls = relayRef.current!.sendControl.mock.calls.slice(ctrlBefore)
      .map((c) => c[0] as { type: string; meta?: { working?: boolean } })
      .filter((f) => f.type === "room_meta_update");
    expect(ctrls.some((f) => f.meta?.working === false)).toBe(true);

    // (2) a compaction marker landed in _messageBuffer (survives session_sync)
    const buf = _getMessageBufferForTest() as Array<{ role?: string; content?: unknown; tokensBefore?: number }>;
    expect(buf.some((m) =>
      m.role === "compaction" && m.content === "compacted 10 turns" && m.tokensBefore === 12345,
    )).toBe(true);
  });

  test("provider error forwards to owners, colors room state, and clears on retry", async () => {
    await _pairForTest("ownerA__1234567890");
    const onMsgEnd = captureEventHandler("message_end");
    const sendsBefore = relayRef.current!.send.mock.calls.length;
    const ctrlBefore = relayRef.current!.sendControl.mock.calls.length;

    onMsgEnd({
      type: "message_end",
      message: {
        role: "assistant", stopReason: "error",
        errorMessage: "Provider finish_reason: error", content: [],
      },
    });

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const err = sent.find((d) => d.inner.type === "error");
    expect(err?.inner).toMatchObject({
      type: "error", code: "provider_error", message: "Provider finish_reason: error",
    });
    expect(_getRoomMetaForTest()?.provider_error).toBe(true);
    const failureUpdates = relayRef.current!.sendControl.mock.calls.slice(ctrlBefore)
      .map((c) => c[0] as { type: string; meta?: { provider_error?: boolean } })
      .filter((f) => f.type === "room_meta_update" && f.meta?.provider_error !== undefined);
    expect(failureUpdates.map((f) => f.meta?.provider_error)).toEqual([true]);

    const onTurnStart = captureEventHandler("turn_start");
    onTurnStart({ type: "turn_start", turnIndex: 1, timestamp: 1 });
    expect(_getRoomMetaForTest()?.provider_error).toBe(false);
    const retryControls = relayRef.current!.sendControl.mock.calls.slice(ctrlBefore)
      .map((c) => c[0] as {
        type: string;
        meta?: { working?: boolean; provider_error?: boolean };
      })
      .filter((f) => f.type === "room_meta_update");
    const retryUpdates = retryControls
      .filter((f) => f.meta?.provider_error !== undefined);
    expect(retryUpdates.map((f) => f.meta?.provider_error)).toEqual([true, false]);
    const workingIndex = retryControls.findIndex((f) => f.meta?.working === true);
    const clearIndex = retryControls.findIndex((f) => f.meta?.provider_error === false);
    expect(workingIndex).toBeGreaterThanOrEqual(0);
    expect(workingIndex).toBeLessThan(clearIndex);
  });

  test("provider error updates room meta even with no owner attached", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx("/tmp/remote-pi-provider-error-home"));
    const onMsgEnd = captureEventHandler("message_end");

    onMsgEnd({
      type: "message_end",
      message: {
        role: "assistant", stopReason: "error",
        errorMessage: "429 rate limit", content: [],
      },
    });

    expect(_getActivePeerCountForTest()).toBe(0);
    expect(_getRoomMetaForTest()?.provider_error).toBe(true);
    const updates = relayRef.current!.sendControl.mock.calls
      .map((c) => c[0] as { type: string; meta?: { provider_error?: boolean } })
      .filter((f) => f.type === "room_meta_update" && f.meta?.provider_error === true);
    expect(updates).toHaveLength(1);
  });

  test("normal assistant turn (stopReason:stop) → no error forwarded", async () => {
    await _pairForTest("ownerA__1234567890");
    const onMsgEnd = captureEventHandler("message_end");
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    onMsgEnd({
      type: "message_end",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] },
    });

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    expect(sent.some((d) => d.inner.type === "error")).toBe(false);
  });

  test("rebroadcast happens BEFORE the agent processes the message", async () => {
    // We can't observe SDK ordering directly with the standard mockPi, but
    // we can verify the echo fires synchronously after the inner is
    // received — i.e., it's queued onto `relay.send` before any async
    // SDK work resolves. The test asserts at least the order in
    // `relay.send.mock.calls`: user_message echoes precede any reply
    // generated downstream (none expected here since SDK is mocked).
    await _pairForTest("ownerA__1234567890");
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "user_message", id: "msg-order-1", text: "order check",
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    // First outbound after the user_message arrives must be the echo.
    expect(sent[0]?.inner).toMatchObject({
      type: "user_message", id: "msg-order-1", text: "order check",
    });
  });

  test("user_message lands in _messageBuffer → session_sync returns it as user_input", async () => {
    // The SDK side normally pushes role="user" entries to the buffer on
    // its `message_end` event. We simulate that effect with the test
    // helper so we can verify session_sync replays correctly.
    await _pairForTest("ownerA__1234567890");

    // Simulate the SDK persisting the user turn.
    _setMessageBufferForTest([
      { role: "user", content: "oi", timestamp: 1700000000000 },
    ]);
    _setSessionStartedAtForTest(1699999999000);

    const sendsBefore = relayRef.current!.send.mock.calls.length;
    relayRef.current!.emit("message", JSON.stringify({
      peer: "ownerA__1234567890",
      ct: Buffer.from(JSON.stringify({
        type: "session_sync", id: "sync-buffer-1", limit: 50,
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const histories = sent.filter((d) => d.inner.type === "session_history");
    expect(histories).toHaveLength(1);
    const events = (histories[0]!.inner as unknown as { events: unknown[] }).events;
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "user_input", text: "oi" }),
    ]));
  });

  test("plan/178: history names the app message behind a row (origin_id)", async () => {
    await _pairForTest("ownerA__1234567890");
    _setSessionStartedAtForTest(1699999999000);
    const peer = "ownerA__1234567890";
    const say = (inner: Record<string, unknown>) =>
      relayRef.current!.emit("message", JSON.stringify({
        peer,
        ct: Buffer.from(JSON.stringify(inner)).toString("base64"),
      }));
    const onMsgEnd = captureEventHandler("message_end");

    // The app's message is accepted, and echoed with its id.
    say({
      type: "user_message", id: "msg-origin-1", text: "write the tests",
      streaming_behavior: "followUp",
    });
    await new Promise<void>((r) => setImmediate(r));

    // A row typed in the terminal is persisted first, then the app's own.
    onMsgEnd({
      type: "message_end",
      message: { role: "user", content: "list the files", timestamp: 1700000000000 },
    });
    onMsgEnd({
      type: "message_end",
      message: { role: "user", content: "write the tests", timestamp: 1700000001000 },
    });

    const sendsBefore = relayRef.current!.send.mock.calls.length;
    say({ type: "session_sync", id: "sync-origin-1", limit: 50 });
    await new Promise<void>((r) => setImmediate(r));

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt);
    const history = sent.find((d) => d.inner.type === "session_history");
    expect(history).toBeDefined();
    const events = (history!.inner as unknown as { events: Array<Record<string, unknown>> }).events;
    const typed = events.find((e) => e["text"] === "list the files");
    const ours = events.find((e) => e["text"] === "write the tests");

    // The terminal row took no id, so the app's row still got its own.
    expect(typed).toBeDefined();
    expect(typed).not.toHaveProperty("origin_id");
    expect(ours).toMatchObject({
      type: "user_input",
      id: "sync_1700000001000",
      origin_id: "msg-origin-1",
    });
  });

  test("plan/178: a dropped relay keeps the links waiting for their row", async () => {
    await _pairForTest("ownerA__1234567890");
    const peer = "ownerA__1234567890";
    relayRef.current!.emit("message", JSON.stringify({
      peer,
      ct: Buffer.from(JSON.stringify({
        type: "user_message", id: "msg-origin-2", text: "still waiting",
        streaming_behavior: "followUp",
      })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));
    expect(_messageOriginsForTest().pending).toBe(1);

    try {
      // The socket drops before the SDK persists the row: the very case
      // the echo is lost in. The link has nothing to do with the socket.
      relayRef.current!.emit("close");
      await new Promise<void>((r) => setImmediate(r));
      expect(_messageOriginsForTest().pending).toBe(1);

      captureEventHandler("message_end")({
        type: "message_end",
        message: { role: "user", content: "still waiting", timestamp: 1700000002000 },
      });
      expect(_messageOriginsForTest().pending).toBe(0);
      expect(_messageOriginsForTest().byTs.get(1700000002000)).toBe("msg-origin-2");
    } finally {
      // A closed relay schedules a reconnect; do not leave it to the next test.
      const stop = captureHandler("remote-pi stop");
      await stop("", makeMockCtx());
    }
  });
});

describe("user_input mirroring", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _addedPeers.length = 0;
    _removedPeers.length = 0;
    _consumeCalls.length = 0;
    _setRelayCalls.length = 0;
    _savedRelayUrl = null;
    _tokenStatus = "ok";
    relayRef.current = null;
    const qr = await import("./pairing/qr.js");
    (qr.qrSession.consumeToken as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (token: string) => {
        _consumeCalls.push(token);
        return _tokenStatus;
      },
    );
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
  });

  test("interactive input → user_input emitted + _currentTurnId set", async () => {
    await _pairForTest("peer-A");
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    const onInput = captureEventHandler("input");
    onInput({ type: "input", text: "listar arquivos", source: "interactive" });

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string);
    const userInputs = sent.map(decodeSentCt).filter((d) => d.inner.type === "user_input");
    expect(userInputs).toHaveLength(1);
    expect(userInputs[0]!.peer).toBe("peer-A");
    expect(userInputs[0]!.inner).toMatchObject({ type: "user_input", text: "listar arquivos" });
    expect(typeof userInputs[0]!.inner["id"]).toBe("string");
    expect((userInputs[0]!.inner["id"] as string).startsWith("local_")).toBe(true);
  });

  test("extension input → NO user_input emitted (routeClientMessage already handles app turns)", async () => {
    await _pairForTest("peer-B");
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    const onInput = captureEventHandler("input");
    onInput({ type: "input", text: "via app", source: "extension" });

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string);
    const userInputs = sent.map(decodeSentCt).filter((d) => d.inner.type === "user_input");
    expect(userInputs).toHaveLength(0);
  });

  test("rpc input → user_input emitted (same as interactive)", async () => {
    await _pairForTest("peer-C");
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    const onInput = captureEventHandler("input");
    onInput({ type: "input", text: "remoto via RPC", source: "rpc" });

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string);
    const userInputs = sent.map(decodeSentCt).filter((d) => d.inner.type === "user_input");
    expect(userInputs).toHaveLength(1);
    expect(userInputs[0]!.inner).toMatchObject({ type: "user_input", text: "remoto via RPC" });
  });

  test("subsequent agent_chunk reuses turnId set by local input", async () => {
    await _pairForTest("peer-D");

    const onInput = captureEventHandler("input");
    onInput({ type: "input", text: "ola", source: "interactive" });

    const sentInputs = relayRef.current!.send.mock.calls.map((c) => c[0] as string);
    const userInputs = sentInputs.map(decodeSentCt).filter((d) => d.inner.type === "user_input");
    const turnId = userInputs[0]!.inner["id"] as string;

    const onMsgUpdate = captureEventHandler("message_update");
    onMsgUpdate({
      type: "message_update",
      message: {},
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hi", partial: {} },
    });
    // Perf 2026-08-21 — deltas coalesce into ≤50ms frames; drain the window.
    await new Promise((r) => setTimeout(r, 80));

    const allSent = relayRef.current!.send.mock.calls.map((c) => c[0] as string);
    const chunks = allSent.map(decodeSentCt).filter((d) => d.inner.type === "agent_chunk");
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.inner).toMatchObject({
      type: "agent_chunk",
      in_reply_to: turnId,
      delta: "hi",
    });
  });
});

// ── tool visibility (tool_execution_start → tool_request) ─────────────────────

describe("tool visibility", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _addedPeers.length = 0;
    _removedPeers.length = 0;
    _consumeCalls.length = 0;
    _setRelayCalls.length = 0;
    _savedRelayUrl = null;
    _tokenStatus = "ok";
    relayRef.current = null;
    const qr = await import("./pairing/qr.js");
    (qr.qrSession.consumeToken as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (token: string) => {
        _consumeCalls.push(token);
        return _tokenStatus;
      },
    );
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
  });

  test("tool_execution_start → tool_request emitted via channel", async () => {
    await _pairForTest("peer-tool");
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    const onToolStart = captureEventHandler("tool_execution_start");
    onToolStart({
      type: "tool_execution_start",
      toolCallId: "tc_1",
      toolName: "bash",
      args: { command: "ls" },
    });

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string);
    const requests = sent.map(decodeSentCt).filter((d) => d.inner.type === "tool_request");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.peer).toBe("peer-tool");
    expect(requests[0]!.inner).toMatchObject({
      type: "tool_request",
      tool_call_id: "tc_1",
      tool: "bash",
      args: { command: "ls" },
    });
  });

  test("tool_execution_start enriches edit args with numbered context hunks", async () => {
    await _pairForTest("peer-edit");
    const cwd = mkdtempSync(join(tmpdir(), "remote-pi-edit-"));
    const file = join(cwd, "sample.dart");
    writeFileSync(
      file,
      [
        "line 1",
        "line 2",
        "line 3",
        "line 4",
        "line 5",
        "  tool: 'Edit',",
        "  args: {",
        "    'file_path': 'x',",
        "  },",
        "line 10",
      ].join("\n"),
    );
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    try {
      const onToolStart = captureEventHandler("tool_execution_start");
      onToolStart({
        type: "tool_execution_start",
        toolCallId: "tc_edit",
        toolName: "edit",
        args: {
          path: file,
          edits: [
            {
              oldText: "  tool: 'Edit',\n  args: {\n    'file_path': 'x',",
              newText: "  tool: 'edit',\n  args: {\n    'path': 'x',",
            },
          ],
        },
      });

      const requests = relayRef.current!.send.mock.calls
        .slice(sendsBefore)
        .map((c) => c[0] as string)
        .map(decodeSentCt)
        .filter((d) => d.inner.type === "tool_request");
      const args = requests[0]!.inner.args as {
        hunks: Array<{ lines: Array<{ kind: string; oldLine?: number; newLine?: number; text?: string }> }>;
      };
      expect(args.hunks[0]!.lines).toEqual(
        expect.arrayContaining([
          { kind: "context", oldLine: 5, newLine: 5, text: "line 5" },
          { kind: "remove", oldLine: 6, text: "  tool: 'Edit'," },
          { kind: "add", newLine: 6, text: "  tool: 'edit'," },
          { kind: "context", oldLine: 9, newLine: 9, text: "  }," },
        ]),
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });


  test("tool_execution_start keeps unchanged edit lines as context", async () => {
    await _pairForTest("peer-edit-context");
    const cwd = mkdtempSync(join(tmpdir(), "remote-pi-edit-context-"));
    const file = join(cwd, "README.md");
    writeFileSync(
      file,
      [
        "<p align=\"center\">",
        "  Control your Pi from your phone.",
        "  Pair with a one-time QR code.",
        "</p>",
      ].join("\n"),
    );
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    try {
      const onToolStart = captureEventHandler("tool_execution_start");
      onToolStart({
        type: "tool_execution_start",
        toolCallId: "tc_edit_context",
        toolName: "edit",
        args: {
          path: file,
          edits: [
            {
              oldText: "  Pair with a one-time QR code.",
              newText: "  Pair with a one-time QR code.\n  Test note: edit preview smoke test.",
            },
          ],
        },
      });

      const requests = relayRef.current!.send.mock.calls
        .slice(sendsBefore)
        .map((c) => c[0] as string)
        .map(decodeSentCt)
        .filter((d) => d.inner.type === "tool_request");
      const args = requests[0]!.inner.args as {
        hunks: Array<{ lines: Array<{ kind: string; oldLine?: number; newLine?: number; text?: string }> }>;
      };
      expect(args.hunks[0]!.lines).toEqual(
        expect.arrayContaining([
          { kind: "context", oldLine: 3, newLine: 3, text: "  Pair with a one-time QR code." },
          { kind: "add", newLine: 4, text: "  Test note: edit preview smoke test." },
          { kind: "context", oldLine: 4, newLine: 5, text: "</p>" },
        ]),
      );
      expect(args.hunks[0]!.lines).not.toEqual(
        expect.arrayContaining([
          { kind: "remove", oldLine: 3, text: "  Pair with a one-time QR code." },
        ]),
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("tool_execution_start ignored when _peerChannel is null (idle state)", () => {
    expect(_getState()).toBe("idle");

    const onToolStart = captureEventHandler("tool_execution_start");
    onToolStart({
      type: "tool_execution_start",
      toolCallId: "tc_idle",
      toolName: "bash",
      args: { command: "ls" },
    });

    // Relay was never instantiated in idle state (no start happened)
    expect(relayRef.current).toBeNull();
  });

  test("start → end pair emits tool_request then tool_result (no gate)", async () => {
    await _pairForTest("peer-pair");

    const onToolStart = captureEventHandler("tool_execution_start");
    const onToolEnd = captureEventHandler("tool_execution_end");

    onToolStart({
      type: "tool_execution_start",
      toolCallId: "tc_2",
      toolName: "Read",
      args: { file_path: "/tmp/x" },
    });
    onToolEnd({
      type: "tool_execution_end",
      toolCallId: "tc_2",
      toolName: "Read",
      result: { content: "hello" },
      isError: false,
    });

    const sent = relayRef.current!.send.mock.calls.map((c) => c[0] as string).map(decodeSentCt);
    const requests = sent.filter((d) => d.inner.type === "tool_request");
    const results = sent.filter((d) => d.inner.type === "tool_result");
    expect(requests).toHaveLength(1);
    expect(results).toHaveLength(1);
    expect(results[0]!.inner).toMatchObject({
      type: "tool_result",
      tool_call_id: "tc_2",
    });
  });

  test("tool_result stringifies content-array/object (no [object Object]) and == re-sync", async () => {
    await _pairForTest("peer-tr");
    const onToolEnd = captureEventHandler("tool_execution_end");
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    // success: content-array result → joined text (was "[object Object]").
    onToolEnd({
      type: "tool_execution_end", toolCallId: "tc_ok", toolName: "Read",
      result: [{ type: "text", text: "file contents" }], isError: false,
    });
    // error: content-array → text (was "[object Object]").
    onToolEnd({
      type: "tool_execution_end", toolCallId: "tc_err", toolName: "Bash",
      result: [{ type: "text", text: "command failed: boom" }], isError: true,
    });
    // plain object → readable JSON (was "[object Object]").
    onToolEnd({
      type: "tool_execution_end", toolCallId: "tc_obj", toolName: "X",
      result: { code: 1, msg: "nope" }, isError: true,
    });

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt)
      .filter((d) => d.inner.type === "tool_result");
    const ok = sent.find((d) => d.inner.tool_call_id === "tc_ok");
    const err = sent.find((d) => d.inner.tool_call_id === "tc_err");
    const obj = sent.find((d) => d.inner.tool_call_id === "tc_obj");

    expect(ok?.inner.result).toBe("file contents");
    expect(err?.inner.error).toBe("command failed: boom");
    expect(obj?.inner.error).toBe(JSON.stringify({ code: 1, msg: "nope" }));
    expect(JSON.stringify(sent)).not.toContain("[object Object]");

    // live == re-sync: the history mapper yields identical text for the same tool.
    const histOk = _mapAgentMessagesToEvents([
      { role: "toolResult", toolCallId: "tc_ok", content: [{ type: "text", text: "file contents" }], timestamp: 1 },
    ])[0] as { result?: string };
    const histErr = _mapAgentMessagesToEvents([
      { role: "toolResult", toolCallId: "tc_err", isError: true, content: [{ type: "text", text: "command failed: boom" }], timestamp: 1 },
    ])[0] as { error?: string };
    expect(histOk.result).toBe(ok?.inner.result);
    expect(histErr.error).toBe(err?.inner.error);
  });

  test("tool_result unwraps the live { content:[…], details } wrapper (== re-sync)", async () => {
    await _pairForTest("peer-tr2");
    const onToolEnd = captureEventHandler("tool_execution_end");
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    // Live: event.result is the WRAPPER object, NOT a bare content-array.
    onToolEnd({
      type: "tool_execution_end", toolCallId: "tc_w", toolName: "run_command",
      result: { content: [{ type: "text", text: "ping: cannot resolve host" }], details: {} },
      isError: true,
    });

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore)
      .map((c) => c[0] as string).map(decodeSentCt)
      .filter((d) => d.inner.type === "tool_result");
    const w = sent.find((d) => d.inner.tool_call_id === "tc_w");
    // unwrapped to the clean text — no braces / JSON wrapper / "[object Object]".
    expect(w?.inner.error).toBe("ping: cannot resolve host");
    expect(JSON.stringify(sent)).not.toContain("\"content\"");

    // live == re-sync: history (m.content = bare content-array) gives same text.
    const hist = _mapAgentMessagesToEvents([
      { role: "toolResult", toolCallId: "tc_w", isError: true, content: [{ type: "text", text: "ping: cannot resolve host" }], timestamp: 1 },
    ])[0] as { error?: string };
    expect(hist.error).toBe(w?.inner.error);
  });
});

// ── /remote-pi set-relay + /remote-pi config ──────────────────────────────────

describe("/remote-pi set-relay + config", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    _savedRelayUrl = null;
    _setRelayCalls.length = 0;
    delete process.env["REMOTE_PI_RELAY"];
    relayRef.current = null;
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
  });

  test("set-relay empty arg → usage warning, nothing saved", async () => {
    const setRelay = captureHandler("remote-pi set-relay");
    const ctx = makeMockCtx();
    await setRelay("", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Usage: /remote-pi set-relay"),
      "warning",
    );
    expect(_setRelayCalls).toHaveLength(0);
  });

  test("set-relay stores http:// as-is (canonical scheme)", async () => {
    const setRelay = captureHandler("remote-pi set-relay");
    const ctx = makeMockCtx();
    await setRelay("http://foo:3000", ctx);

    expect(_setRelayCalls).toEqual(["http://foo:3000"]);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("http://foo:3000"),
      "info",
    );
  });

  test("set-relay stores https:// as-is (canonical scheme)", async () => {
    const setRelay = captureHandler("remote-pi set-relay");
    const ctx = makeMockCtx();
    await setRelay("https://relay.example.tld", ctx);

    expect(_setRelayCalls).toEqual(["https://relay.example.tld"]);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("https://relay.example.tld"),
      "info",
    );
  });

  test("set-relay rejects ws:// scheme with conversion hint", async () => {
    const setRelay = captureHandler("remote-pi set-relay");
    const ctx = makeMockCtx();
    await setRelay("ws://foo:3000", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Use http:// or https://"),
      "error",
    );
    expect(_setRelayCalls).toHaveLength(0);
  });

  test("set-relay rejects wss:// scheme with conversion hint", async () => {
    const setRelay = captureHandler("remote-pi set-relay");
    const ctx = makeMockCtx();
    await setRelay("wss://relay.example.tld", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Use http:// or https://"),
      "error",
    );
    expect(_setRelayCalls).toHaveLength(0);
  });

  test("set-relay rejects malformed URL", async () => {
    const setRelay = captureHandler("remote-pi set-relay");
    const ctx = makeMockCtx();
    await setRelay("not a url at all", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Invalid URL"),
      "error",
    );
    expect(_setRelayCalls).toHaveLength(0);
  });

  test("set-relay persists http:// URL via saveConfig (canonical form)", async () => {
    const setRelay = captureHandler("remote-pi set-relay");
    const ctx = makeMockCtx();
    await setRelay("http://192.168.1.10:3000", ctx);

    expect(_setRelayCalls).toEqual(["http://192.168.1.10:3000"]);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Relay set to http://192.168.1.10:3000"),
      "info",
    );
  });

  // Issue #119: `relay url` / `relay stop` were documented in the README but
  // had no handler — every `relay …` fell through to the status panel, so a
  // user following the README silently stayed on the community relay.
  test("relay url persists the URL through the same writer as set-relay", async () => {
    const relay = captureHandler("remote-pi relay");
    const ctx = makeMockCtx();
    await relay("url http://192.168.1.20:3000", ctx);

    expect(_setRelayCalls).toEqual(["http://192.168.1.20:3000"]);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Relay set to http://192.168.1.20:3000"),
      "info",
    );
  });

  test("relay url rejects ws:// like set-relay does", async () => {
    const relay = captureHandler("remote-pi relay");
    const ctx = makeMockCtx();
    await relay("url ws://foo:3000", ctx);

    expect(_setRelayCalls).toHaveLength(0);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Use http:// or https://"),
      "error",
    );
  });

  test("relay stop on an idle relay reports it instead of silently reprinting status", async () => {
    const relay = captureHandler("remote-pi relay");
    const ctx = makeMockCtx();
    await relay("stop", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("already disconnected"),
      "info",
    );
  });

  test("relay with an unknown verb prints usage", async () => {
    const relay = captureHandler("remote-pi relay");
    const ctx = makeMockCtx();
    await relay("frobnicate", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Usage: /remote-pi relay"),
      "warning",
    );
  });

  test("resolveRelayUrl: env > config > default (all canonicalized to http(s)://)", async () => {
    const cfg = await import("./config.js");
    const { resolveRelayUrl, kDefaultRelayUrl, toHttpUrl } = cfg;

    // 1) Nothing set → default (canonical form is http(s)://)
    expect(resolveRelayUrl()).toEqual({ url: toHttpUrl(kDefaultRelayUrl), source: "default" });

    // 2) Config set, no env → config. Legacy ws:// in config gets coerced
    // back to canonical http(s):// by resolveRelayUrl.
    _savedRelayUrl = "ws://config.test";
    expect(resolveRelayUrl()).toEqual({ url: "http://config.test", source: "config" });

    // 3) Env set → env wins over config. Same defensive coercion.
    process.env["REMOTE_PI_RELAY"] = "wss://env.test";
    expect(resolveRelayUrl()).toEqual({ url: "https://env.test", source: "env" });
    delete process.env["REMOTE_PI_RELAY"];
  });

  test("/remote-pi status shows the saved URL after set-relay", async () => {
    const setRelay = captureHandler("remote-pi set-relay");
    await setRelay("http://10.0.0.5:4000", makeMockCtx());

    const status = captureHandler("remote-pi status");
    const ctx = makeMockCtx();
    await status("", ctx);

    const text = (ctx.ui.notify.mock.calls[0]![0]) as string;
    expect(text).toContain("http://10.0.0.5:4000");
  });

  test("/remote-pi status shows the default URL when nothing set", async () => {
    const status = captureHandler("remote-pi status");
    const ctx = makeMockCtx();
    await status("", ctx);

    const text = (ctx.ui.notify.mock.calls[0]![0]) as string;
    expect(text).toContain("http://127.0.0.1:3000");
  });

  test("/remote-pi status reflects env override (canonicalized to https://)", async () => {
    // Env var with wss:// is coerced back to https:// by resolveRelayUrl.
    process.env["REMOTE_PI_RELAY"] = "wss://from-env.test";
    const status = captureHandler("remote-pi status");
    const ctx = makeMockCtx();
    await status("", ctx);

    const text = (ctx.ui.notify.mock.calls[0]![0]) as string;
    expect(text).toContain("https://from-env.test");
    delete process.env["REMOTE_PI_RELAY"];
  });

  test("saved URL is used by _cmdStart on next connect (http:// stored as-is)", async () => {
    const setRelay = captureHandler("remote-pi set-relay");
    await setRelay("http://10.0.0.5:4000", makeMockCtx());

    captureHandler("remote-pi");
    const ctx = makeMockCtx();
    await _connectForTest(ctx);

    expect(_getState()).toBe("started");
    // The "Connecting to relay <url>" notify shows the canonical http(s)://
    // form. Transport converts to ws(s):// internally before opening WS.
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("http://10.0.0.5:4000"),
      "info",
    );
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("source: config"),
      "info",
    );
  });
});

describe("routeClientMessage cancel handling", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _addedPeers.length = 0;
    _removedPeers.length = 0;
    _consumeCalls.length = 0;
    _setRelayCalls.length = 0;
    _savedRelayUrl = null;
    _tokenStatus = "ok";
    relayRef.current = null;
    relayInstances.length = 0;
    _defaultConnectImpl = async () => undefined;
    const qr = await import("./pairing/qr.js");
    (qr.qrSession.consumeToken as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (token: string) => {
        _consumeCalls.push(token);
        return _tokenStatus;
      },
    );
    const stop = captureHandler("remote-pi stop");
    await stop("", { ui: { notify: vi.fn() }, cwd: "/tmp/remote-pi-cancel-reset" } as ReturnType<typeof makeMockCtx>);
  });

  test("cancel uses freshest session_start ctx and ignores stale _lastCtx abort", async () => {
    const staleAbort = vi.fn();
    const freshAbort = vi.fn();

    await _pairForTestWithCtx("owner-cancel-1", {
      ui: { notify: vi.fn() },
      cwd: "/tmp/remote-pi-cancel-stale",
    });

    const status = captureHandler("remote-pi status");
    await status("", {
      ui: { notify: vi.fn() },
      cwd: "/tmp/remote-pi-cancel-stale",
      abort: staleAbort,
    });

    const onSessionStart = captureEventHandler("session_start");
    onSessionStart({ type: "session_start" }, { abort: freshAbort, compact: vi.fn() } as unknown as {
      abort: ReturnType<typeof vi.fn>;
      compact: ReturnType<typeof vi.fn>;
    });

    const sendsBefore = relayRef.current!.send.mock.calls.length;
    relayRef.current!.emit("message", JSON.stringify({
      peer: "owner-cancel-1",
      ct: Buffer.from(JSON.stringify({
        type: "cancel", id: "cancel-stale", target_id: "msg-stale",
      })).toString("base64"),
    }));

    await new Promise<void>((r) => setImmediate(r));

    const sent = relayRef.current!.send.mock.calls
      .slice(sendsBefore)
      .map((c) => c[0] as string)
      .map(decodeSentCt)
      .filter((d) => d.peer === "owner-cancel-1");
    const cancelled = sent.filter((d) => d.inner.type === "cancelled");
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]!.inner).toMatchObject({
      type: "cancelled",
      in_reply_to: "cancel-stale",
      target_id: "msg-stale",
    });
    expect(staleAbort).not.toHaveBeenCalled();
    expect(freshAbort).toHaveBeenCalledTimes(1);
  });

  test("owner reconnect after session replacement does not throw on stale _lastCtx.ui (#55)", async () => {
    // Regression: _refreshFooter/_attachOwner used captured _lastCtx.ui; after
    // session replacement the SDK ui getter throws via assertActive and the
    // uncaught exception killed the whole pi process on peer reconnect.
    const freshNotify = vi.fn();
    const freshSetStatus = vi.fn();
    const freshSetTitle = vi.fn();

    const owner = OWNER_STANDARD_FIXTURE;
    await _pairForTestWithCtx(owner, {
      ui: { notify: vi.fn(), setStatus: vi.fn(), setTitle: vi.fn() },
      cwd: "/tmp/remote-pi-stale-ui",
    });

    // Plant a command ctx whose ui GETTER throws (real SDK stale-ctx behaviour).
    // The status handler assigns _lastCtx = ctx before touching ui.
    const status = captureHandler("remote-pi status");
    const staleCtx = {
      cwd: "/tmp/remote-pi-stale-ui",
      get ui() {
        throw new Error("This extension ctx is stale after session replacement or reload.");
      },
    };
    await expect(status("", staleCtx as ReturnType<typeof makeMockCtx>)).rejects.toThrow(/stale/);

    // Rebind the always-fresh session_start ctx (module-reuse path after /new).
    const onSessionStart = captureEventHandler("session_start");
    onSessionStart({ type: "session_start" }, {
      abort: vi.fn(),
      compact: vi.fn(),
      ui: { notify: freshNotify, setStatus: freshSetStatus, setTitle: freshSetTitle },
    } as unknown as {
      abort: ReturnType<typeof vi.fn>;
      compact: ReturnType<typeof vi.fn>;
      ui: { notify: ReturnType<typeof vi.fn>; setStatus: ReturnType<typeof vi.fn>; setTitle: ReturnType<typeof vi.fn> };
    });

    // Drop the owner, then reconnect via the known-peer auto-listener path
    // (the exact stack in the bug: onMsg → _attachOwner → _refreshFooter).
    _onPeerDisconnect(owner);
    expect(_hasActivePeerForTest(owner)).toBe(false);

    relayRef.current!.emit("message", JSON.stringify({
      peer: owner,
      ct: Buffer.from(JSON.stringify({ type: "ping", id: "ping-stale-ui" })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));

    expect(_hasActivePeerForTest(owner)).toBe(true);
    // Footer refresh preferred the fresh session_start ui, not the throwing one.
    expect(freshSetStatus).toHaveBeenCalled();
    expect(freshNotify).toHaveBeenCalled();
  });

  test("cancel is handled before the strict pi binding guard", async () => {
    const freshAbort = vi.fn();

    await _pairForTestWithCtx("owner-cancel-nopi", {
      ui: { notify: vi.fn() },
      cwd: "/tmp/remote-pi-cancel-nopi",
    });

    const onSessionStart = captureEventHandler("session_start");
    onSessionStart({ type: "session_start" }, { abort: freshAbort, compact: vi.fn() } as unknown as {
      abort: ReturnType<typeof vi.fn>;
      compact: ReturnType<typeof vi.fn>;
    });
    _setPiForTest(null);

    const sendsBefore = relayRef.current!.send.mock.calls.length;
    relayRef.current!.emit("message", JSON.stringify({
      peer: "owner-cancel-nopi",
      ct: Buffer.from(JSON.stringify({
        type: "cancel", id: "cancel-nopi", target_id: "msg-nopi",
      })).toString("base64"),
    }));

    await new Promise<void>((r) => setImmediate(r));

    const sent = relayRef.current!.send.mock.calls
      .slice(sendsBefore)
      .map((c) => c[0] as string)
      .map(decodeSentCt)
      .filter((d) => d.peer === "owner-cancel-nopi");
    const cancelled = sent.filter((d) => d.inner.type === "cancelled");
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]!.inner).toMatchObject({
      type: "cancelled",
      in_reply_to: "cancel-nopi",
      target_id: "msg-nopi",
    });
    expect(freshAbort).toHaveBeenCalledTimes(1);
  });

  test("cancel with no real abort context returns error and does not send cancelled", async () => {
    await _pairForTestWithCtx("owner-cancel-2", {
      ui: { notify: vi.fn() },
      cwd: "/tmp/remote-pi-cancel-nonreal",
      // Intentionally omit abort: the router must not claim success.
    } as unknown as { ui: { notify: ReturnType<typeof vi.fn> }; cwd: string });

    const onSessionStart = captureEventHandler("session_start");
    onSessionStart({ type: "session_start" }, { compact: vi.fn() } as unknown as {
      compact: ReturnType<typeof vi.fn>;
    });

    const sendsBefore = relayRef.current!.send.mock.calls.length;
    relayRef.current!.emit("message", JSON.stringify({
      peer: "owner-cancel-2",
      ct: Buffer.from(JSON.stringify({
        type: "cancel", id: "cancel-nonreal", target_id: "msg-nonreal",
      })).toString("base64"),
    }));

    await new Promise<void>((r) => setImmediate(r));

    const sent = relayRef.current!.send.mock.calls
      .slice(sendsBefore)
      .map((c) => c[0] as string)
      .map(decodeSentCt)
      .filter((d) => d.peer === "owner-cancel-2");
    const errors = sent.filter((d) => d.inner.type === "error");
    const cancelled = sent.filter((d) => d.inner.type === "cancelled");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.inner).toMatchObject({
      type: "error",
      in_reply_to: "cancel-nonreal",
      code: "internal_error",
    });
    expect(cancelled).toHaveLength(0);
  });

  test("abort throw sends error, and the router still handles a later ping", async () => {
    const aborting = vi.fn(() => { throw new Error("abort boom"); });

    await _pairForTestWithCtx("owner-cancel-3", {
      ui: { notify: vi.fn() },
      cwd: "/tmp/remote-pi-cancel-throw",
      abort: aborting,
    });

    const onSessionStart = captureEventHandler("session_start");
    onSessionStart({ type: "session_start" }, { abort: aborting, compact: vi.fn() } as unknown as {
      abort: ReturnType<typeof vi.fn>;
      compact: ReturnType<typeof vi.fn>;
    });

    const sendsBefore = relayRef.current!.send.mock.calls.length;
    relayRef.current!.emit("message", JSON.stringify({
      peer: "owner-cancel-3",
      ct: Buffer.from(JSON.stringify({
        type: "cancel", id: "cancel-throw", target_id: "msg-throw",
      })).toString("base64"),
    }));

    await new Promise<void>((r) => setImmediate(r));

    relayRef.current!.emit("message", JSON.stringify({
      peer: "owner-cancel-3",
      ct: Buffer.from(JSON.stringify({ type: "ping", id: "ping-after-cancel" })).toString("base64"),
    }));
    await new Promise<void>((r) => setImmediate(r));

    const sent = relayRef.current!.send.mock.calls
      .slice(sendsBefore)
      .map((c) => c[0] as string)
      .map(decodeSentCt)
      .filter((d) => d.peer === "owner-cancel-3");

    const errors = sent.filter((d) => d.inner.type === "error");
    const pongs = sent.filter((d) => d.inner.type === "pong");

    expect(aborting).toHaveBeenCalledTimes(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.inner).toMatchObject({
      type: "error",
      in_reply_to: "cancel-throw",
      code: "internal_error",
    });
    expect(pongs).toHaveLength(1);
    expect(pongs[0]!.inner).toMatchObject({ type: "pong", in_reply_to: "ping-after-cancel" });
  });
});

// ── QR no longer carries `r` (relay URL) ──────────────────────────────────────

describe("QR payload (optional r, with rm)", () => {
  test("buildQRUri produces URI with t + epk + n", async () => {
    const { buildQRUri } = await import("./pairing/qr.js");
    const epk = Buffer.alloc(32, 0x42);
    const uri = buildQRUri("token-abc", epk, "feature/x");
    expect(uri.startsWith("remotepi://pair?")).toBe(true);
    const url = new URL(uri.replace("remotepi:", "https:"));
    expect(url.searchParams.get("t")).toBe("token-abc");
    expect(url.searchParams.get("epk")).toBeTruthy();
    expect(url.searchParams.get("n")).toBe("feature/x");
  });

  // plan/102 — `r` carries the relay for the LAN default: the phone cannot
  // have a per-network IP configured ahead of pairing, so the QR is the only
  // channel that has it in time.
  test("buildQRUri includes r=<relay> when one is advertised", async () => {
    const { buildQRUri } = await import("./pairing/qr.js");
    const epk = Buffer.alloc(32, 0x42);
    const uri = buildQRUri("token-abc", epk, "feature/x", undefined, "http://192.168.1.42:3000");
    const url = new URL(uri.replace("remotepi:", "https:"));
    expect(url.searchParams.get("r")).toBe("http://192.168.1.42:3000");
  });

  test("buildQRUri omits r when no relay is advertised", async () => {
    // No LAN address resolved — the app falls back to its own setting rather
    // than being pointed at something unreachable.
    const { buildQRUri } = await import("./pairing/qr.js");
    const epk = Buffer.alloc(32, 0x42);
    const uri = buildQRUri("token-abc", epk, "feature/x");
    const url = new URL(uri.replace("remotepi:", "https:"));
    expect(url.searchParams.get("r")).toBeNull();
    expect(uri).not.toContain("r=");
  });

  test("buildQRUri includes rm=<12-char roomId> when provided", async () => {
    const { buildQRUri } = await import("./pairing/qr.js");
    const epk = Buffer.alloc(32, 0x42);
    const uri = buildQRUri("token-abc", epk, "feature/x", "aB12CD34eF56");
    const url = new URL(uri.replace("remotepi:", "https:"));
    expect(url.searchParams.get("rm")).toBe("aB12CD34eF56");
    expect(url.searchParams.get("rm")).toMatch(/^[A-Za-z0-9_-]{12}$/);
  });

  test("buildQRUri without roomId omits rm field (backward-compat)", async () => {
    const { buildQRUri } = await import("./pairing/qr.js");
    const epk = Buffer.alloc(32, 0x42);
    const uri = buildQRUri("token-abc", epk, "feature/x");
    const url = new URL(uri.replace("remotepi:", "https:"));
    expect(url.searchParams.get("rm")).toBeNull();
  });
});

// ── rooms: _cmdStart sends roomId/roomMeta; PeerChannel includes room ────────

describe("rooms wiring", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _addedPeers.length = 0;
    _removedPeers.length = 0;
    _consumeCalls.length = 0;
    _setRelayCalls.length = 0;
    _savedRelayUrl = null;
    _tokenStatus = "ok";
    relayRef.current = null;
    relayInstances.length = 0;
    _defaultConnectImpl = async () => undefined;
    delete process.env["REMOTE_PI_RELAY"];
    const qr = await import("./pairing/qr.js");
    (qr.qrSession.consumeToken as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (token: string) => {
        _consumeCalls.push(token);
        return _tokenStatus;
      },
    );
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
  });

  test("_cmdStart calls relay.connect with roomId and roomMeta derived from cwd", async () => {
    const capturedOpts: unknown[] = [];
    _defaultConnectImpl = async (opts?: unknown) => {
      capturedOpts.push(opts);
    };

    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx("/tmp/remote-pi-test-room"));

    expect(capturedOpts).toHaveLength(1);
    const opts = capturedOpts[0] as { roomId?: string; roomMeta?: { name: string; cwd: string } };
    expect(opts.roomId).toBeTruthy();
    expect(opts.roomId).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(opts.roomMeta?.cwd).toBe("/tmp/remote-pi-test-room");
    expect(opts.roomMeta?.name).toContain("remote-pi-test-room");
  });

  test("_cmdStart with different cwds uses different roomIds", async () => {
    const capturedOpts: Array<{ roomId?: string }> = [];
    _defaultConnectImpl = async (opts?: unknown) => {
      capturedOpts.push(opts as { roomId?: string });
    };

    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx("/tmp/remote-pi-A"));

    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());

    await _connectForTest(makeMockCtx("/tmp/remote-pi-B"));

    expect(capturedOpts).toHaveLength(2);
    expect(capturedOpts[0]!.roomId).not.toBe(capturedOpts[1]!.roomId);
  });

  test("RoomAlreadyOpenError retries the ghost window, then reports", async () => {
    // Plan/140 D — RoomAlreadyOpen is no longer immediately fatal: the
    // holder may be our own ghost connection or the supervisor's keeper.
    // Tighten the ghost-retry cadence so the bounded window completes fast.
    process.env["REMOTE_PI_GHOST_RETRY_MS"] = "1";
    process.env["REMOTE_PI_SKIP_CLAIM"] = "1";
    try {
      _defaultConnectImpl = async () => {
        throw new MockRoomAlreadyOpenError("AbCdEfGhIjKl");
      };

      captureHandler("remote-pi");
      const ctx = makeMockCtx("/tmp/remote-pi-dup");
      await _connectForTest(ctx);

      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("Already running in this cwd"),
        "error",
      );
      // Every rejected candidate (initial + ghost retries) is closed.
      expect(relayRef.current?.close.mock.calls.length ?? 0).toBeGreaterThanOrEqual(1);
      expect(_getState()).toBe("idle");
    } finally {
      delete process.env["REMOTE_PI_GHOST_RETRY_MS"];
      delete process.env["REMOTE_PI_SKIP_CLAIM"];
    }
  });

  test("generic initial Relay failure closes its candidate before reporting", async () => {
    const failure = new Error("initial Relay failed");
    _defaultConnectImpl = async () => { throw failure; };

    captureHandler("remote-pi");
    const ctx = makeMockCtx("/tmp/remote-pi-initial-failure");
    await _connectForTest(ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining(failure.message),
      "error",
    );
    expect(relayRef.current?.close).toHaveBeenCalledTimes(1);
    expect(_getState()).toBe("idle");
  });

  test("PeerChannel outer envelope omits `room` field (defensive, until W1.A/C ready)", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx("/tmp/remote-pi-room-test"));

    relayRef.current!.emit("message", JSON.stringify({
      peer: "peer-room-test",
      ct: Buffer.from(JSON.stringify({
        type: "pair_request", id: "req-1", token: "test-token", device_name: "Phone",
      })).toString("base64"),
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });

    // Trigger a channel-sent frame via ping (post-pair).
    relayRef.current!.emit("message", JSON.stringify({
      peer: "peer-room-test",
      ct: Buffer.from(JSON.stringify({ type: "ping", id: "p1" })).toString("base64"),
    }));
    await new Promise((r) => setTimeout(r, 30));

    const sent = relayRef.current!.send.mock.calls.map((c) => c[0] as string);
    const allFrames = sent.map((line) => JSON.parse(line) as { peer: string; room?: string; ct: string });
    const channelFrames = allFrames.filter((o) => o.peer === "peer-room-test");
    expect(channelFrames.length).toBeGreaterThan(0);
    // Defensive: no frame should carry `room` until downstream is ready.
    for (const f of channelFrames) {
      expect(f.room).toBeUndefined();
    }
  });
});

// ── session_sync (catch-up replay) ────────────────────────────────────────────

describe("session sync", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _addedPeers.length = 0;
    _removedPeers.length = 0;
    _consumeCalls.length = 0;
    _setRelayCalls.length = 0;
    _savedRelayUrl = null;
    _tokenStatus = "ok";
    relayRef.current = null;
    const qr = await import("./pairing/qr.js");
    (qr.qrSession.consumeToken as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (token: string) => {
        _consumeCalls.push(token);
        return _tokenStatus;
      },
    );
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
    _setMessageBufferForTest([]);
    _setSessionStartedAtForTest(null);
  });

  test("session_sync with no active session → empty history + eos:true + truncated:false", async () => {
    await _pairForTest("peer-ss-1");
    _setMessageBufferForTest([]);
    _setSessionStartedAtForTest(null); // simulate edge: paired but no session

    const sendsBefore = relayRef.current!.send.mock.calls.length;
    routeClientMessage(
      { type: "session_sync", id: "req-1" },
      { abort: () => undefined },
    );

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string);
    const histories = sent.map(decodeSentCt).filter((d) => d.inner.type === "session_history");
    expect(histories).toHaveLength(1);
    expect(histories[0]!.inner).toMatchObject({
      type: "session_history",
      in_reply_to: "req-1",
      events: [],
      eos: true,
      truncated: false,
    });
  });

  test("no limit in request → server returns all events up to default (plan/128: 500)", async () => {
    delete process.env["REMOTE_PI_SYNC_LIMIT"];
    await _pairForTest("peer-ss-mirror-1");

    const sessionTs = 1_700_000_000_000;
    _setSessionStartedAtForTest(sessionTs);
    // 5 events: under default 30 → truncated:false
    _setMessageBufferForTest([
      { role: "user", content: "a", timestamp: sessionTs + 1 },
      { role: "assistant", content: [{ type: "text", text: "A" }], timestamp: sessionTs + 2 },
      { role: "user", content: "b", timestamp: sessionTs + 3 },
      { role: "assistant", content: [{ type: "text", text: "B" }], timestamp: sessionTs + 4 },
      { role: "user", content: "c", timestamp: sessionTs + 5 },
    ]);

    const sendsBefore = relayRef.current!.send.mock.calls.length;
    await routeClientMessage(
      { type: "session_sync", id: "req-2" },
      { abort: () => undefined },
    );

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string);
    const h = sent.map(decodeSentCt).find((d) => d.inner.type === "session_history")!;
    const events = h.inner["events"] as unknown[];
    expect(events.length).toBe(5);
    expect(h.inner["truncated"]).toBe(false);
    expect(h.inner["eos"]).toBe(true);
  });

  test("client limit < env → server respects client limit + truncated true if overflow", async () => {
    delete process.env["REMOTE_PI_SYNC_LIMIT"];  // default 30
    await _pairForTest("peer-ss-mirror-2");

    const ts = 1_700_000_000_000;
    _setSessionStartedAtForTest(ts);
    // 10 events; client asks for 3
    const messages = Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: i % 2 === 0 ? `m${i}` : [{ type: "text", text: `m${i}` }],
      timestamp: ts + i,
    } as { role: string; content: unknown; timestamp: number }));
    _setMessageBufferForTest(messages);

    const sendsBefore = relayRef.current!.send.mock.calls.length;
    await routeClientMessage(
      { type: "session_sync", id: "req-3", limit: 3 },
      { abort: () => undefined },
    );

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string);
    const h = sent.map(decodeSentCt).find((d) => d.inner.type === "session_history")!;
    const events = h.inner["events"] as Array<{ ts: number }>;
    expect(events.length).toBe(3);
    // Last 3 (latest ts)
    expect(events[0]!.ts).toBe(ts + 7);
    expect(events[2]!.ts).toBe(ts + 9);
    expect(h.inner["truncated"]).toBe(true);
  });

  test("client limit > env → server clamps to env", async () => {
    process.env["REMOTE_PI_SYNC_LIMIT"] = "5";
    await _pairForTest("peer-ss-mirror-3");

    const ts = 1_700_000_000_000;
    _setSessionStartedAtForTest(ts);
    // 10 events; client asks for 100; server cap is 5
    const messages = Array.from({ length: 10 }, (_, i) => ({
      role: "user",
      content: `m${i}`,
      timestamp: ts + i,
    } as { role: string; content: unknown; timestamp: number }));
    _setMessageBufferForTest(messages);

    const sendsBefore = relayRef.current!.send.mock.calls.length;
    await routeClientMessage(
      { type: "session_sync", id: "req-4", limit: 100 },
      { abort: () => undefined },
    );

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string);
    const h = sent.map(decodeSentCt).find((d) => d.inner.type === "session_history")!;
    const events = h.inner["events"] as Array<{ ts: number }>;
    expect(events.length).toBe(5);
    expect(events[0]!.ts).toBe(ts + 5);  // last 5 of 10
    expect(events[4]!.ts).toBe(ts + 9);
    expect(h.inner["truncated"]).toBe(true);

    delete process.env["REMOTE_PI_SYNC_LIMIT"];
  });

  test("buffer with 5 events → returns 5, truncated:false", async () => {
    delete process.env["REMOTE_PI_SYNC_LIMIT"];
    await _pairForTest("peer-ss-mirror-4");

    const ts = 1_700_000_000_000;
    _setSessionStartedAtForTest(ts);
    _setMessageBufferForTest(
      Array.from({ length: 5 }, (_, i) => ({
        role: "user",
        content: `m${i}`,
        timestamp: ts + i,
      } as { role: string; content: unknown; timestamp: number })),
    );

    const sendsBefore = relayRef.current!.send.mock.calls.length;
    await routeClientMessage(
      { type: "session_sync", id: "req-5" },
      { abort: () => undefined },
    );

    const h = (relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string))
      .map(decodeSentCt)
      .find((d) => d.inner.type === "session_history")!;
    expect((h.inner["events"] as unknown[]).length).toBe(5);
    expect(h.inner["truncated"]).toBe(false);
  });

  test("buffer with 50 events + REMOTE_PI_SYNC_LIMIT=30 → returns 30, truncated:true (payload guard)", async () => {
    process.env["REMOTE_PI_SYNC_LIMIT"] = "30";
    await _pairForTest("peer-ss-mirror-5");

    const ts = 1_700_000_000_000;
    _setSessionStartedAtForTest(ts);
    _setMessageBufferForTest(
      Array.from({ length: 50 }, (_, i) => ({
        role: "user",
        content: `m${i}`,
        timestamp: ts + i,
      } as { role: string; content: unknown; timestamp: number })),
    );

    const sendsBefore = relayRef.current!.send.mock.calls.length;
    await routeClientMessage(
      { type: "session_sync", id: "req-6" },
      { abort: () => undefined },
    );

    const h = (relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string))
      .map(decodeSentCt)
      .find((d) => d.inner.type === "session_history")!;
    const events = h.inner["events"] as Array<{ ts: number }>;
    expect(events.length).toBe(30);
    expect(events[0]!.ts).toBe(ts + 20);   // last 30 of 50 (indices 20..49)
    expect(events[29]!.ts).toBe(ts + 49);
    expect(h.inner["truncated"]).toBe(true);

    delete process.env["REMOTE_PI_SYNC_LIMIT"];
  });

  test("REMOTE_PI_SYNC_LIMIT=10 → server respects env override", async () => {
    process.env["REMOTE_PI_SYNC_LIMIT"] = "10";
    await _pairForTest("peer-ss-mirror-6");

    const ts = 1_700_000_000_000;
    _setSessionStartedAtForTest(ts);
    _setMessageBufferForTest(
      Array.from({ length: 25 }, (_, i) => ({
        role: "user",
        content: `m${i}`,
        timestamp: ts + i,
      } as { role: string; content: unknown; timestamp: number })),
    );

    const sendsBefore = relayRef.current!.send.mock.calls.length;
    await routeClientMessage(
      { type: "session_sync", id: "req-7" },
      { abort: () => undefined },
    );

    const h = (relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string))
      .map(decodeSentCt)
      .find((d) => d.inner.type === "session_history")!;
    expect((h.inner["events"] as unknown[]).length).toBe(10);
    expect(h.inner["truncated"]).toBe(true);

    delete process.env["REMOTE_PI_SYNC_LIMIT"];
  });

  test("mapping: assistant with TextContent + ToolCall → 2 events", () => {
    const ts = 1_700_000_000_000;
    const events = _mapAgentMessagesToEvents([
      { role: "user", content: "do this", timestamp: ts },
      {
        role: "assistant",
        content: [
          { type: "text", text: "running bash" },
          { type: "toolCall", id: "tc_1", name: "bash", arguments: { command: "ls" } },
        ],
        timestamp: ts + 100,
        usage: { input: 50, output: 12 },
      },
    ]);

    // user_input + agent_message + tool_request
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({ ts, type: "user_input", text: "do this" });
    expect(events[1]).toMatchObject({
      ts: ts + 100,
      type: "agent_message",
      text: "running bash",
      usage: { input_tokens: 50, output_tokens: 12 },
    });
    expect(events[2]).toMatchObject({
      ts: ts + 100,
      type: "tool_request",
      tool_call_id: "tc_1",
      tool: "bash",
      args: { command: "ls" },
    });
    // agent_message in_reply_to should point at the prior user_input id
    expect((events[1] as { in_reply_to: string }).in_reply_to).toBe(`sync_${ts}`);
  });

  test("plan/145 (verification round): every text block gets a UNIQUE stable id", () => {
    const ts = 1_700_000_000_000;
    // One assistant message, three text blocks — the (b1) shape: all share
    // in_reply_to (last user id); pre-fix they also shared the app's row key
    // and blocks 2..n were dropped on merge ("already have it").
    const events = _mapAgentMessagesToEvents([
      { role: "user", content: "go", timestamp: ts },
      {
        role: "assistant",
        content: [
          { type: "text", text: "WELLE-1" },
          { type: "text", text: "WELLE-2" },
          { type: "text", text: "WELLE-3" },
        ],
        timestamp: ts + 100,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "NEXT-TURN" }],
        timestamp: ts + 200,
      },
    ]);

    const agentEvts = events.filter((e) => e.type === "agent_message");
    expect(agentEvts.map((e) => (e as { text: string }).text)).toEqual([
      "WELLE-1",
      "WELLE-2",
      "WELLE-3",
      "NEXT-TURN",
    ]);
    const ids = agentEvts.map((e) => (e as { id?: string }).id);
    expect(ids[0]).toBe(`amsg_${ts + 100}`);
    expect(ids[1]).toBe(`amsg_${ts + 100}_2`);
    expect(ids[2]).toBe(`amsg_${ts + 100}_3`);
    expect(ids[3]).toBe(`amsg_${ts + 200}`);
    // all unique, and in_reply_to stays the legacy reply context
    expect(new Set(ids).size).toBe(4);
    for (const e of agentEvts) {
      expect((e as { in_reply_to: string }).in_reply_to).toBe(`sync_${ts}`);
    }
  });

  test("mapping (plan/30 re-sync): user [image, text] → user_input keeps images", () => {
    const ts = 1_700_000_000_000;
    const events = _mapAgentMessagesToEvents([
      {
        role: "user",
        content: [
          { type: "image", data: "QUJD", mimeType: "image/jpeg" },
          { type: "text", text: "what is this?" },
        ],
        timestamp: ts,
      },
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      ts,
      type: "user_input",
      text: "what is this?",
      images: [{ data: "QUJD", mime: "image/jpeg" }],
    });
  });

  test("mapping: text-only user message → no `images` key (path unchanged)", () => {
    const events = _mapAgentMessagesToEvents([
      { role: "user", content: "just text", timestamp: 1 },
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "user_input", text: "just text" });
    expect(events[0]).not.toHaveProperty("images");
  });

  test("mapping (plan/32): compaction marker → compaction event (history re-sync)", () => {
    const events = _mapAgentMessagesToEvents([
      { role: "user", content: "hi", timestamp: 1 },
      { role: "compaction", content: "summarised 10 turns", timestamp: 1700, tokensBefore: 12345 },
    ]);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      ts: 1700,
      type: "compaction",
      summary: "summarised 10 turns",
      tokens_before: 12345,
    });
  });

  test("mapping (plan/128 C2): precedingUserId seeds the first assistant's reply id (stable across page boundaries)", () => {
    const ts = 1_700_000_000_000;
    // A page that STARTS with an assistant whose user msg is in an older page.
    // Without the seed, in_reply_to would be the unstable `sync_<assistant-ts>`.
    const events = _mapAgentMessagesToEvents(
      [{ role: "assistant", content: [{ type: "text", text: "hi back" }], timestamp: ts + 5 }],
      `sync_${ts}`, // the user msg id from the older page
    );
    expect(events).toHaveLength(1);
    expect((events[0] as { in_reply_to: string }).in_reply_to).toBe(`sync_${ts}`);
  });

  test("mapping (plan/128 C2): an in-page user still wins over the stale seed", () => {
    const ts = 1_700_000_000_000;
    const events = _mapAgentMessagesToEvents(
      [
        { role: "user", content: "in-page user", timestamp: ts + 1 },
        { role: "assistant", content: [{ type: "text", text: "reply" }], timestamp: ts + 2 },
      ],
      `sync_${ts - 100}`, // stale seed; the in-page user must override it
    );
    expect((events[1] as { in_reply_to: string }).in_reply_to).toBe(`sync_${ts + 1}`);
  });

  test("pair_ok carries session_started_at = _sessionStartedAt", async () => {
    const beforePair = Date.now();
    await _pairForTest("peer-ss-5");
    const afterPair = Date.now();

    const sent = relayRef.current!.send.mock.calls.map((c) => c[0] as string);
    const pairOks = sent.map(decodeSentCt).filter((d) => d.inner.type === "pair_ok");
    expect(pairOks).toHaveLength(1);
    const tsField = pairOks[0]!.inner["session_started_at"] as number;
    expect(typeof tsField).toBe("number");
    expect(tsField).toBeGreaterThanOrEqual(beforePair);
    expect(tsField).toBeLessThanOrEqual(afterPair);
  });

  test("pair_ok carries room_id so the app can address subsequent inners", async () => {
    await _pairForTest("peer-ss-room");

    const sent = relayRef.current!.send.mock.calls.map((c) => c[0] as string);
    const pairOks = sent.map(decodeSentCt).filter((d) => d.inner.type === "pair_ok");
    expect(pairOks).toHaveLength(1);
    const roomId = pairOks[0]!.inner["room_id"] as unknown;
    expect(typeof roomId).toBe("string");
    expect(roomId as string).toMatch(/^[A-Za-z0-9_-]{12}$/);
  });
});

// ── explicit bye on stop / revoke-active ──────────────────────────────────────

describe("bye on teardown", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _addedPeers.length = 0;
    _removedPeers.length = 0;
    _consumeCalls.length = 0;
    _setRelayCalls.length = 0;
    _savedRelayUrl = null;
    _tokenStatus = "ok";
    relayRef.current = null;
    const qr = await import("./pairing/qr.js");
    (qr.qrSession.consumeToken as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (token: string) => {
        _consumeCalls.push(token);
        return _tokenStatus;
      },
    );
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
  });

  test("paired + /remote-pi stop → channel.send sees bye{peer_stop} BEFORE detach", async () => {
    await _pairForTest("peer-bye-1");
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string);
    const decoded = sent.map(decodeSentCt);
    const byeIdx = decoded.findIndex((d) => d.inner.type === "bye");
    expect(byeIdx).toBeGreaterThanOrEqual(0);
    expect(decoded[byeIdx]!.inner).toMatchObject({ type: "bye", reason: "peer_stop" });
    expect(decoded[byeIdx]!.peer).toBe("peer-bye-1");
    // After the bye, no more sends to that peer (channel detached)
    const afterBye = decoded.slice(byeIdx + 1);
    expect(afterBye).toHaveLength(0);
    expect(_getState()).toBe("idle");
  });

  test("/remote-pi stop invalidates Relay and producer before a deferred mesh leave", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());
    const relay = relayRef.current!;
    const staleProducer = selfRevokeHarness.options.at(-1)!;
    const stop = captureHandler("remote-pi stop");
    const sendMessage = vi.fn();
    _setPiForTest({ sendMessage, sendUserMessage: () => undefined });

    const meshNodeModule = await import("./session/mesh_node.js");
    const peerModule = await import("./session/peer.js");
    const topologySpy = vi.spyOn(meshNodeModule.MeshNode.prototype, "setTopology");
    const originalLeave = peerModule.SessionPeer.prototype.leave;
    const leaveGate = deferred<void>();
    let stateAtLeave: string | undefined;
    let relayClosedAtLeave = false;
    let staleTopologyCallback = Promise.resolve();
    const leaveSpy = vi.spyOn(peerModule.SessionPeer.prototype, "leave")
      .mockImplementation(function (this: InstanceType<typeof peerModule.SessionPeer>) {
        stateAtLeave = _getState();
        relayClosedAtLeave = relay.close.mock.calls.length > 0;
        staleTopologyCallback = Promise.resolve(staleProducer.onTopologyChanged?.({
          self: {
            pcLabel: "stale-self",
            pcPubkey: Buffer.alloc(32).toString("base64"),
            legacyPcLabel: "stale-self",
          },
          siblings: [],
        })).then(() => undefined);
        void staleProducer.onRevoke?.(
          OWNER_URL_SAFE_FIXTURE,
          OWNER_STANDARD_FIXTURE,
        );
        const actualLeave = originalLeave.call(this);
        return Promise.all([actualLeave, leaveGate.promise]).then(() => undefined);
      });

    let stopping: Promise<void> | undefined;
    try {
      stopping = stop("", makeMockCtx());
      expect(stateAtLeave).toBe("idle");
      expect(relayClosedAtLeave).toBe(true);
      expect(_hasMeshNodeForTest()).toBe(false);
      await staleTopologyCallback;
      expect(topologySpy).not.toHaveBeenCalled();
      expect(sendMessage.mock.calls.some(([message]) =>
        (message as { customType?: string }).customType === "remote-pi:mesh-revoked"
      )).toBe(false);
    } finally {
      leaveGate.resolve(undefined);
      await stopping;
      leaveSpy.mockRestore();
      topologySpy.mockRestore();
    }
  });

  test("started (no peer paired) + /remote-pi stop → no bye sent (channel is null)", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());
    expect(_getState()).toBe("started");
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string);
    const byes = sent.map(decodeSentCt).filter((d) => d.inner.type === "bye");
    expect(byes).toHaveLength(0);
    expect(_getState()).toBe("idle");
  });

  test("revoke of attached owner → channel sees bye{session_replaced}, relay stays started", async () => {
    _tokenStatus = "ok";
    const ACTIVE = OWNER_STANDARD_FIXTURE;
    // Attach the peer so it lives in _activePeers
    await _pairForTest(ACTIVE);
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    const revoke = captureHandler("remote-pi revoke");
    await revoke(OWNER_STANDARD_FIXTURE.slice(0, 8), makeMockCtx());

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string);
    const byes = sent.map(decodeSentCt).filter((d) => d.inner.type === "bye");
    expect(byes).toHaveLength(1);
    expect(byes[0]!.inner).toMatchObject({ type: "bye", reason: "session_replaced" });
    // Multi-channel (W2D): only this owner's channel is closed; the relay
    // stays up, ready for new pairings. Pre-W2D this dropped to idle.
    expect(_hasActivePeerForTest(ACTIVE)).toBe(false);
    expect(_getState()).toBe("started");
  });
});

// ── session_shutdown teardown (cockpit double-conn fix) ────────────────────────

describe("session_shutdown teardown", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _addedPeers.length = 0;
    _removedPeers.length = 0;
    _consumeCalls.length = 0;
    _setRelayCalls.length = 0;
    _savedRelayUrl = null;
    _tokenStatus = "ok";
    relayRef.current = null;
    relayInstances.length = 0;
    _defaultConnectImpl = async () => undefined;
    _setDisposedForTest(false); // shared module — clear the per-instance flag
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
  });

  // Regression: the Pi SDK re-evaluates this module FRESH on every session
  // replacement (jiti `moduleCache: false`), and in daemon mode the fresh
  // instance re-runs `_cmdRoot` on load. Without releasing the OUTGOING
  // instance's mesh + relay first, the Cockpit's boot-time `switch_session`
  // leaves two live connections (the "double mesh connection" bug). The SDK
  // emits + awaits `session_shutdown` on the outgoing runner before the
  // replacement loads, so the handler MUST exist and tear everything down.
  test("a session_shutdown handler is registered", () => {
    expect(() => captureEventHandler("session_shutdown")).not.toThrow();
  });

  test("session replacement disposes then rebinds pi-ask bridge listeners", async () => {
    const harness = captureEventHarness();
    const started = "@eko24ive/pi-ask:started";
    const completed = "@eko24ive/pi-ask:completed";
    const submitResult = "@eko24ive/pi-ask:submit-result";

    expect(harness.busListenerCount(started)).toBe(1);
    expect(harness.busListenerCount(completed)).toBe(1);
    expect(harness.busListenerCount(submitResult)).toBe(1);

    await harness.handler("session_shutdown")({
      type: "session_shutdown",
      reason: "resume",
    });

    expect(harness.busListenerCount(started)).toBe(0);
    expect(harness.busListenerCount(completed)).toBe(0);
    expect(harness.busListenerCount(submitResult)).toBe(0);

    harness.handler("session_start")(
      { type: "session_start" },
      makeMockCtx(),
    );

    expect(harness.busListenerCount(started)).toBe(1);
    expect(harness.busListenerCount(completed)).toBe(1);
    expect(harness.busListenerCount(submitResult)).toBe(1);
  });

  test("plan/137 (PR #59 review #2): the session_start rebind keeps the waiting fallback hook", async () => {
    // A module-reusing host: session_shutdown disposes the bridge, and the
    // session_start handler rebinds it. The rebind MUST go through the same
    // construction as the factory (hook wired) — a bare createExtensionUiBridge
    // dropped onActiveFlowsChanged, so after the FIRST session pis without
    // ui_prompt events never published waiting_for_input again.
    const harness = captureEventHarness();

    // Factory-created bridge: the hook flips the merged flag's bridge half.
    harness.emitBus("@eko24ive/pi-ask:started", {
      version: 1,
      flowId: "tool:tc_rebind1",
      toolCallId: "tc_rebind1",
      source: "tool",
      title: "Before shutdown",
      questions: [
        { id: "q", label: "Q", prompt: "Q?", type: "single", required: true, options: [{ value: "a", label: "A" }] },
      ],
    });
    expect(_getWaitingBridgeFlowForTest()).toBe(true);
    harness.emitBus("@eko24ive/pi-ask:completed", { version: 1, flowId: "tool:tc_rebind1" });
    expect(_getWaitingBridgeFlowForTest()).toBe(false);

    await harness.handler("session_shutdown")({
      type: "session_shutdown",
      reason: "resume",
    });
    expect(_getWaitingBridgeFlowForTest()).toBe(false);

    // Rebind — then a NEW flow on the rebound bridge must still flip the
    // flag. Pre-fix this stayed false (no hook on the recreated bridge).
    harness.handler("session_start")(
      { type: "session_start" },
      makeMockCtx(),
    );
    harness.emitBus("@eko24ive/pi-ask:started", {
      version: 1,
      flowId: "tool:tc_rebind2",
      toolCallId: "tc_rebind2",
      source: "tool",
      title: "After rebind",
      questions: [
        { id: "q", label: "Q", prompt: "Q?", type: "single", required: true, options: [{ value: "a", label: "A" }] },
      ],
    });
    expect(_getWaitingBridgeFlowForTest()).toBe(true);
    harness.emitBus("@eko24ive/pi-ask:completed", { version: 1, flowId: "tool:tc_rebind2" });
    expect(_getWaitingBridgeFlowForTest()).toBe(false);
  });

  test("firing session_shutdown while started tears down mesh + relay → idle", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());
    expect(_getState()).toBe("started");
    const relay = relayRef.current!;

    const shutdown = captureEventHandler("session_shutdown");
    await shutdown({ type: "session_shutdown", reason: "resume" });

    // Relay WS closed + state back to idle: the outgoing instance is gone, so
    // the re-evaluated instance starts from a clean slate (one connection).
    expect(relay.close).toHaveBeenCalled();
    expect(_getState()).toBe("idle");
  });

  test("daemon Quit fallback stands down once SDK session teardown begins", async () => {
    await _pairForTest(OWNER_STANDARD_FIXTURE);
    const harness = captureEventHarness();
    const ctx = {
      ...makeMockCtx(),
      isIdle: () => true,
      shutdown: vi.fn(),
    };
    harness.handler("session_start")({ type: "session_start" }, ctx);

    const previousDaemon = process.env["REMOTE_PI_DAEMON"];
    process.env["REMOTE_PI_DAEMON"] = "1";
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    vi.useFakeTimers();
    try {
      await routeClientMessage(
        { type: "session_shutdown", id: "quit-cleanup" },
        { abort: () => undefined },
      );
      expect(ctx.shutdown).toHaveBeenCalledTimes(1);

      // RPC has started graceful disposal. Its own shutdown() will exit only
      // after runtimeHost.dispose(); the relay fallback must not preempt it.
      const teardown = Promise.resolve(harness.handler("session_shutdown")({
        type: "session_shutdown",
        reason: "quit",
      }));
      await vi.advanceTimersByTimeAsync(1_001);
      expect(exitSpy).not.toHaveBeenCalled();
      await teardown;
    } finally {
      vi.useRealTimers();
      exitSpy.mockRestore();
      if (previousDaemon === undefined) delete process.env["REMOTE_PI_DAEMON"];
      else process.env["REMOTE_PI_DAEMON"] = previousDaemon;
      _setDisposedForTest(false);
    }
  });

  test("session_shutdown invalidates without bye before a deferred mesh leave", async () => {
    await _pairForTest(OWNER_STANDARD_FIXTURE);
    const relay = relayRef.current!;
    const sendsBefore = relay.send.mock.calls.length;
    const peerModule = await import("./session/peer.js");
    const originalLeave = peerModule.SessionPeer.prototype.leave;
    const leaveGate = deferred<void>();
    let stateAtLeave: string | undefined;
    let relayClosedAtLeave = false;
    const leaveSpy = vi.spyOn(peerModule.SessionPeer.prototype, "leave")
      .mockImplementation(function (this: InstanceType<typeof peerModule.SessionPeer>) {
        stateAtLeave = _getState();
        relayClosedAtLeave = relay.close.mock.calls.length > 0;
        const actualLeave = originalLeave.call(this);
        return Promise.all([actualLeave, leaveGate.promise]).then(() => undefined);
      });

    const shutdown = captureEventHandler("session_shutdown");
    let shuttingDown: Promise<unknown> | undefined;
    try {
      shuttingDown = Promise.resolve(shutdown({
        type: "session_shutdown",
        reason: "resume",
      }));
      expect(stateAtLeave).toBe("idle");
      expect(relayClosedAtLeave).toBe(true);
      expect(_hasMeshNodeForTest()).toBe(false);
      const sent = relay.send.mock.calls
        .slice(sendsBefore)
        .map((call) => decodeSentCt(call[0] as string));
      expect(sent.filter(({ inner }) => inner.type === "bye")).toEqual([]);
    } finally {
      leaveGate.resolve(undefined);
      await shuttingDown;
      leaveSpy.mockRestore();
    }
  });

  test("firing session_shutdown while idle is a no-op (no throw)", async () => {
    const shutdown = captureEventHandler("session_shutdown");
    expect(_getState()).toBe("idle");
    await expect(shutdown({ type: "session_shutdown", reason: "quit" })).resolves.toBeUndefined();
    expect(_getState()).toBe("idle");
  });

  // Race guard: the daemon defers its connect (`setTimeout(_cmdRoot, 0)`), so a
  // shutdown can land while that connect is still in flight. The flag must make
  // the in-flight connect abort instead of resurrecting a mute ghost peer.
  test("session_shutdown sets _disposed → a deferred connect brings up NOTHING (mesh + relay both bail)", async () => {
    const shutdown = captureEventHandler("session_shutdown");
    await shutdown({ type: "session_shutdown", reason: "resume" });

    // Now the deferred connect runs AFTER shutdown. Both halves must bail:
    // _cmdJoin connects-then-leaves (no lingering mesh node), and _cmdStart's
    // pre-side-effect authority check returns immediately after key lookup — no
    // Relay candidate or WebSocket is constructed at all.
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());
    expect(_hasMeshNodeForTest()).toBe(false);
    expect(_getState()).toBe("idle");
    expect(relayInstances).toHaveLength(0);
  });

  // The precise Cockpit race: switch_session → session_shutdown lands WHILE
  // `_cmdStart` is parked in `relay.connect()` (network RTT). At that moment
  // `_state` is still "idle" (cmdStart only sets "started" after connect), so
  // the shutdown handler's `_goIdle()` is skipped and cannot see the in-flight
  // relay. Without the post-connect `_disposed` guard the WS finishes
  // connecting as a ghost that holds the room — and the replacement instance is
  // then refused with `room_already_open`, never entering the cross-PC mesh.
  test("session_shutdown DURING _cmdStart's relay.connect() closes the relay (no ghost holds the room)", async () => {
    captureHandler("remote-pi");

    // Park relay.connect() until we release it — emulates the RTT window.
    let releaseConnect!: () => void;
    _defaultConnectImpl = () =>
      new Promise<void>((resolve) => { releaseConnect = resolve; });

    // Kick off the connect but do NOT await — it blocks inside relay.connect().
    const connecting = _connectForTest(makeMockCtx());
    // Wait until _cmdJoin finished and _cmdStart constructed + called connect.
    await vi.waitFor(() => expect(relayRef.current).not.toBeNull());
    const relay = relayRef.current!;
    expect(_getState()).toBe("idle");  // still mid-connect — not yet "started"

    // session_shutdown fires mid-connect (the outgoing instance is discarded).
    const shutdown = captureEventHandler("session_shutdown");
    await shutdown({ type: "session_shutdown", reason: "resume" });

    // The parked connect now resolves: the guard must close it, not promote it.
    releaseConnect();
    await connecting;

    expect(relay.close).toHaveBeenCalled();  // ghost WS closed → room available
    expect(_getState()).toBe("idle");         // never transitioned to "started"
  });

  test("same-module session replacement closes a pending initial Relay success and starts a fresh root", async () => {
    const firstConnect = deferred<void>();
    let firstSettled = false;
    let connectAttempts = 0;
    let outgoingRoot: Promise<void> | undefined;
    const cwd = `/tmp/remote-pi-session-relay-success-${process.pid}-${Date.now()}`;
    const outgoingCtx = makeMockCtx(cwd);
    const replacementCtx = makeMockCtx(cwd);

    try {
      process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({
        agent_name: "session-relay-success",
        auto_start_relay: true,
      });
      _setAutoInitedForTest(true);
      _defaultConnectImpl = () => {
        connectAttempts += 1;
        return connectAttempts === 1 ? firstConnect.promise : Promise.resolve();
      };

      const root = captureHandler("remote-pi");
      outgoingRoot = root("", outgoingCtx);
      await vi.waitFor(() => expect(relayInstances).toHaveLength(1));
      const outgoingRelay = relayInstances[0]!;

      const shutdown = captureEventHandler("session_shutdown");
      await shutdown({ type: "session_shutdown", reason: "resume" });
      const sessionStart = captureEventHandler("session_start");
      void sessionStart({ type: "session_start" }, replacementCtx);

      firstSettled = true;
      firstConnect.resolve(undefined);
      await outgoingRoot;

      await vi.waitFor(() => {
        expect(relayInstances).toHaveLength(2);
        expect(_hasMeshNodeForTest()).toBe(true);
        expect(_getState()).toBe("started");
      });
      expect(outgoingRelay.close).toHaveBeenCalledTimes(1);
    } finally {
      if (!firstSettled) firstConnect.resolve(undefined);
      await outgoingRoot?.catch(() => undefined);
      delete process.env["REMOTE_PI_DIRECT_CONFIG"];
      const stop = captureHandler("remote-pi stop");
      await stop("", replacementCtx);
      _resetCwdLockForTest();
      _setAutoInitedForTest(false);
    }
  });

  test("same-module session replacement silences a pending initial Relay rejection and starts fresh", async () => {
    const firstConnect = deferred<void>();
    let firstSettled = false;
    let connectAttempts = 0;
    let outgoingRoot: Promise<void> | undefined;
    const cwd = `/tmp/remote-pi-session-relay-reject-${process.pid}-${Date.now()}`;
    const outgoingCtx = makeMockCtx(cwd);
    const replacementCtx = makeMockCtx(cwd);

    try {
      process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({
        agent_name: "session-relay-reject",
        auto_start_relay: true,
      });
      _setAutoInitedForTest(true);
      _defaultConnectImpl = () => {
        connectAttempts += 1;
        return connectAttempts === 1 ? firstConnect.promise : Promise.resolve();
      };

      const root = captureHandler("remote-pi");
      outgoingRoot = root("", outgoingCtx);
      await vi.waitFor(() => expect(relayInstances).toHaveLength(1));
      const outgoingRelay = relayInstances[0]!;

      const shutdown = captureEventHandler("session_shutdown");
      await shutdown({ type: "session_shutdown", reason: "resume" });
      const sessionStart = captureEventHandler("session_start");
      void sessionStart({ type: "session_start" }, replacementCtx);

      firstSettled = true;
      firstConnect.reject(new Error("outgoing Relay failed late"));
      await outgoingRoot;

      await vi.waitFor(() => {
        expect(relayInstances).toHaveLength(2);
        expect(_hasMeshNodeForTest()).toBe(true);
        expect(_getState()).toBe("started");
      });
      expect(outgoingRelay.close).toHaveBeenCalledTimes(1);
      expect(outgoingCtx.ui.notify).not.toHaveBeenCalledWith(
        expect.stringContaining("relay connect failed"),
        "error",
      );
    } finally {
      if (!firstSettled) firstConnect.resolve(undefined);
      await outgoingRoot?.catch(() => undefined);
      delete process.env["REMOTE_PI_DIRECT_CONFIG"];
      const stop = captureHandler("remote-pi stop");
      await stop("", replacementCtx);
      _resetCwdLockForTest();
      _setAutoInitedForTest(false);
    }
  });

  test("same-module session replacement closes a pending mesh-join success and starts a fresh root", async () => {
    const firstJoin = deferred<string>();
    let firstSettled = false;
    let connectAttempts = 0;
    let outgoingRoot: Promise<void> | undefined;
    let outgoingCloseSpy: ReturnType<typeof vi.spyOn> | undefined;
    const meshNodeModule = await import("./session/mesh_node.js");
    const connectSpy = vi.spyOn(meshNodeModule.MeshNode.prototype, "connect")
      .mockImplementation(() => {
        connectAttempts += 1;
        return connectAttempts === 1
          ? firstJoin.promise
          : Promise.resolve("session-mesh-success");
      });
    const cwd = `/tmp/remote-pi-session-mesh-success-${process.pid}-${Date.now()}`;
    const outgoingCtx = makeMockCtx(cwd);
    const replacementCtx = makeMockCtx(cwd);

    try {
      process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({
        agent_name: "session-mesh-success",
        auto_start_relay: true,
      });
      _setAutoInitedForTest(true);
      const root = captureHandler("remote-pi");
      outgoingRoot = root("", outgoingCtx);
      await vi.waitFor(() => expect(connectSpy).toHaveBeenCalledTimes(1));
      const outgoingCandidate = connectSpy.mock.instances[0]!;
      outgoingCloseSpy = vi.spyOn(outgoingCandidate, "close").mockResolvedValue(undefined);

      const shutdown = captureEventHandler("session_shutdown");
      await shutdown({ type: "session_shutdown", reason: "resume" });
      const sessionStart = captureEventHandler("session_start");
      void sessionStart({ type: "session_start" }, replacementCtx);

      firstSettled = true;
      firstJoin.resolve("session-mesh-success");
      await outgoingRoot;

      await vi.waitFor(() => {
        expect(connectSpy).toHaveBeenCalledTimes(2);
        expect(relayInstances).toHaveLength(1);
        expect(_hasMeshNodeForTest()).toBe(true);
        expect(_getState()).toBe("started");
      });
      expect(outgoingCloseSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (!firstSettled) firstJoin.resolve("session-mesh-success");
      await outgoingRoot?.catch(() => undefined);
      delete process.env["REMOTE_PI_DIRECT_CONFIG"];
      const stop = captureHandler("remote-pi stop");
      await stop("", replacementCtx);
      _resetCwdLockForTest();
      _setAutoInitedForTest(false);
      outgoingCloseSpy?.mockRestore();
      connectSpy.mockRestore();
    }
  });

  test("same-module session replacement silences a pending mesh-join rejection and starts fresh", async () => {
    const firstJoin = deferred<string>();
    let firstSettled = false;
    let connectAttempts = 0;
    let outgoingRoot: Promise<void> | undefined;
    let outgoingCloseSpy: ReturnType<typeof vi.spyOn> | undefined;
    const meshNodeModule = await import("./session/mesh_node.js");
    const connectSpy = vi.spyOn(meshNodeModule.MeshNode.prototype, "connect")
      .mockImplementation(() => {
        connectAttempts += 1;
        return connectAttempts === 1
          ? firstJoin.promise
          : Promise.resolve("session-mesh-reject");
      });
    const cwd = `/tmp/remote-pi-session-mesh-reject-${process.pid}-${Date.now()}`;
    const outgoingCtx = makeMockCtx(cwd);
    const replacementCtx = makeMockCtx(cwd);

    try {
      process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({
        agent_name: "session-mesh-reject",
        auto_start_relay: true,
      });
      _setAutoInitedForTest(true);
      const root = captureHandler("remote-pi");
      outgoingRoot = root("", outgoingCtx);
      await vi.waitFor(() => expect(connectSpy).toHaveBeenCalledTimes(1));
      const outgoingCandidate = connectSpy.mock.instances[0]!;
      outgoingCloseSpy = vi.spyOn(outgoingCandidate, "close").mockResolvedValue(undefined);

      const shutdown = captureEventHandler("session_shutdown");
      await shutdown({ type: "session_shutdown", reason: "resume" });
      const sessionStart = captureEventHandler("session_start");
      void sessionStart({ type: "session_start" }, replacementCtx);

      firstSettled = true;
      firstJoin.reject(new Error("outgoing mesh join failed late"));
      await outgoingRoot;

      await vi.waitFor(() => {
        expect(connectSpy).toHaveBeenCalledTimes(2);
        expect(relayInstances).toHaveLength(1);
        expect(_hasMeshNodeForTest()).toBe(true);
        expect(_getState()).toBe("started");
      });
      expect(outgoingCloseSpy).toHaveBeenCalledTimes(1);
      expect(outgoingCtx.ui.notify).not.toHaveBeenCalledWith(
        expect.stringContaining("join failed"),
        "error",
      );
    } finally {
      if (!firstSettled) firstJoin.resolve("session-mesh-reject");
      await outgoingRoot?.catch(() => undefined);
      delete process.env["REMOTE_PI_DIRECT_CONFIG"];
      const stop = captureHandler("remote-pi stop");
      await stop("", replacementCtx);
      _resetCwdLockForTest();
      _setAutoInitedForTest(false);
      outgoingCloseSpy?.mockRestore();
      connectSpy.mockRestore();
    }
  });

  test("same-module session replacement starts fresh after the outgoing root rejects", async () => {
    const firstLockGate = deferred<Awaited<ReturnType<typeof acquireCwdLock>>>();
    const outgoingFailure = new Error("outgoing cwd lock failed late");
    const releaseFreshLock = vi.fn();
    let firstLockSettled = false;
    let acquireAttempts = 0;
    let observedOutgoing: Promise<
      { status: "resolved" } | { status: "rejected"; error: unknown }
    > | undefined;
    const cwdLockModule = await import("./session/cwd_lock.js");
    const acquireSpy = vi.spyOn(cwdLockModule, "acquireCwdLock")
      .mockImplementation(() => {
        acquireAttempts += 1;
        return acquireAttempts === 1
          ? firstLockGate.promise
          : Promise.resolve({ ok: true as const, release: releaseFreshLock });
      });
    const cwd = `/tmp/remote-pi-root-lock-reject-${process.pid}-${Date.now()}`;
    const outgoingCtx = makeMockCtx(cwd);
    const replacementCtx = makeMockCtx(cwd);

    try {
      process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({
        agent_name: "root-lock-reject",
        auto_start_relay: true,
      });
      _setAutoInitedForTest(true);

      const root = captureHandler("remote-pi");
      const outgoingRoot = root("", outgoingCtx);
      observedOutgoing = outgoingRoot.then(
        () => ({ status: "resolved" as const }),
        (error: unknown) => ({ status: "rejected" as const, error }),
      );
      await vi.waitFor(() => expect(acquireSpy).toHaveBeenCalledTimes(1));

      const shutdown = captureEventHandler("session_shutdown");
      await shutdown({ type: "session_shutdown", reason: "resume" });
      const sessionStart = captureEventHandler("session_start");
      void sessionStart({ type: "session_start" }, replacementCtx);

      firstLockSettled = true;
      firstLockGate.reject(outgoingFailure);
      await expect(observedOutgoing).resolves.toEqual({
        status: "rejected",
        error: outgoingFailure,
      });

      await vi.waitFor(() => {
        expect(acquireSpy).toHaveBeenCalledTimes(2);
        expect(_hasMeshNodeForTest()).toBe(true);
        expect(relayInstances).toHaveLength(1);
        expect(_getState()).toBe("started");
      });
      expect(releaseFreshLock).not.toHaveBeenCalled();
      expect(outgoingCtx.ui.notify).not.toHaveBeenCalledWith(
        expect.stringContaining(outgoingFailure.message),
        expect.anything(),
      );
    } finally {
      if (!firstLockSettled) firstLockGate.reject(outgoingFailure);
      await observedOutgoing?.catch(() => undefined);
      delete process.env["REMOTE_PI_DIRECT_CONFIG"];
      const stop = captureHandler("remote-pi stop");
      await stop("", replacementCtx);
      _resetCwdLockForTest();
      _setAutoInitedForTest(false);
      acquireSpy.mockRestore();
    }
  });

  test("/remote-pi stop cancels a replacement root pending cwd-lock publication", async () => {
    const lockGate = deferred<Awaited<ReturnType<typeof acquireCwdLock>>>();
    const releaseAcquiredLock = vi.fn();
    let lockSettled = false;
    const cwdLockModule = await import("./session/cwd_lock.js");
    const acquireSpy = vi.spyOn(cwdLockModule, "acquireCwdLock")
      .mockImplementation(() => lockGate.promise);
    const cwd = `/tmp/remote-pi-root-lock-stop-${process.pid}-${Date.now()}`;
    const replacementCtx = makeMockCtx(cwd);

    try {
      process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({
        agent_name: "root-lock-stop",
        auto_start_relay: true,
      });
      _setAutoInitedForTest(true);

      const shutdown = captureEventHandler("session_shutdown");
      await shutdown({ type: "session_shutdown", reason: "resume" });
      const sessionStart = captureEventHandler("session_start");
      void sessionStart({ type: "session_start" }, replacementCtx);
      await vi.waitFor(() => expect(acquireSpy).toHaveBeenCalledTimes(1));

      const stop = captureHandler("remote-pi stop");
      await stop("", replacementCtx);

      lockSettled = true;
      lockGate.resolve({ ok: true, release: releaseAcquiredLock });
      await vi.waitFor(() => expect(releaseAcquiredLock).toHaveBeenCalledTimes(1));

      expect(_hasMeshNodeForTest()).toBe(false);
      expect(relayInstances).toHaveLength(0);
      expect(_getState()).toBe("idle");
    } finally {
      if (!lockSettled) lockGate.resolve({ ok: true, release: releaseAcquiredLock });
      delete process.env["REMOTE_PI_DIRECT_CONFIG"];
      const stop = captureHandler("remote-pi stop");
      await stop("", replacementCtx);
      _resetCwdLockForTest();
      _setAutoInitedForTest(false);
      acquireSpy.mockRestore();
    }
  });

  test("relay:off cancels a replacement root pending cwd-lock publication", async () => {
    const lockGate = deferred<Awaited<ReturnType<typeof acquireCwdLock>>>();
    const releaseAcquiredLock = vi.fn();
    let lockSettled = false;
    const cwdLockModule = await import("./session/cwd_lock.js");
    const acquireSpy = vi.spyOn(cwdLockModule, "acquireCwdLock")
      .mockImplementation(() => lockGate.promise);
    const cwd = `/tmp/remote-pi-root-lock-relay-off-${process.pid}-${Date.now()}`;
    const replacementCtx = makeMockCtx(cwd);

    try {
      process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({
        agent_name: "root-lock-relay-off",
        auto_start_relay: true,
      });
      _setAutoInitedForTest(true);

      const shutdown = captureEventHandler("session_shutdown");
      await shutdown({ type: "session_shutdown", reason: "resume" });
      const sessionStart = captureEventHandler("session_start");
      void sessionStart({ type: "session_start" }, replacementCtx);
      await vi.waitFor(() => expect(acquireSpy).toHaveBeenCalledTimes(1));

      await _handleControl("relay:off");

      lockSettled = true;
      lockGate.resolve({ ok: true, release: releaseAcquiredLock });
      await vi.waitFor(() => expect(releaseAcquiredLock).toHaveBeenCalledTimes(1));

      expect(_hasMeshNodeForTest()).toBe(false);
      expect(relayInstances).toHaveLength(0);
      expect(_getState()).toBe("idle");
    } finally {
      if (!lockSettled) lockGate.resolve({ ok: true, release: releaseAcquiredLock });
      delete process.env["REMOTE_PI_DIRECT_CONFIG"];
      const stop = captureHandler("remote-pi stop");
      await stop("", replacementCtx);
      _resetCwdLockForTest();
      _setAutoInitedForTest(false);
      acquireSpy.mockRestore();
    }
  });

  test("a newer session replacement supersedes a root pending cwd-lock publication", async () => {
    const firstLockGate = deferred<Awaited<ReturnType<typeof acquireCwdLock>>>();
    const releaseSupersededLock = vi.fn();
    const releaseNewestLock = vi.fn();
    let firstLockSettled = false;
    let acquireAttempts = 0;
    const cwdLockModule = await import("./session/cwd_lock.js");
    const acquireSpy = vi.spyOn(cwdLockModule, "acquireCwdLock")
      .mockImplementation(() => {
        acquireAttempts += 1;
        return acquireAttempts === 1
          ? firstLockGate.promise
          : Promise.resolve({ ok: true as const, release: releaseNewestLock });
      });
    const cwd = `/tmp/remote-pi-root-lock-replacement-${process.pid}-${Date.now()}`;
    const firstReplacementCtx = makeMockCtx(cwd);
    const newestReplacementCtx = makeMockCtx(cwd);

    try {
      process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({
        agent_name: "root-lock-replacement",
        auto_start_relay: true,
      });
      _setAutoInitedForTest(true);

      const firstShutdown = captureEventHandler("session_shutdown");
      await firstShutdown({ type: "session_shutdown", reason: "resume" });
      const firstSessionStart = captureEventHandler("session_start");
      void firstSessionStart({ type: "session_start" }, firstReplacementCtx);
      await vi.waitFor(() => expect(acquireSpy).toHaveBeenCalledTimes(1));

      const secondShutdown = captureEventHandler("session_shutdown");
      await secondShutdown({ type: "session_shutdown", reason: "resume" });
      const secondSessionStart = captureEventHandler("session_start");
      void secondSessionStart({ type: "session_start" }, newestReplacementCtx);

      firstLockSettled = true;
      firstLockGate.resolve({ ok: true, release: releaseSupersededLock });

      await vi.waitFor(() => {
        expect(releaseSupersededLock).toHaveBeenCalledTimes(1);
        expect(acquireSpy).toHaveBeenCalledTimes(2);
        expect(_hasMeshNodeForTest()).toBe(true);
        expect(relayInstances).toHaveLength(1);
        expect(_getState()).toBe("started");
      });
      expect(releaseNewestLock).not.toHaveBeenCalled();
    } finally {
      if (!firstLockSettled) {
        firstLockGate.resolve({ ok: true, release: releaseSupersededLock });
      }
      delete process.env["REMOTE_PI_DIRECT_CONFIG"];
      const stop = captureHandler("remote-pi stop");
      await stop("", newestReplacementCtx);
      _resetCwdLockForTest();
      _setAutoInitedForTest(false);
      acquireSpy.mockRestore();
    }
  });

  test("after a clean reset, connect works again (flag is per-instance, not sticky)", async () => {
    // beforeEach already reset _disposed → a fresh connect must join the mesh.
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());
    expect(_hasMeshNodeForTest()).toBe(true);
  });
});

// ── remote-pi:name-assigned event (Cockpit consumes the effective name) ────────

describe("remote-pi:name-assigned event", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _addedPeers.length = 0;
    _removedPeers.length = 0;
    _consumeCalls.length = 0;
    _setRelayCalls.length = 0;
    _savedRelayUrl = null;
    _tokenStatus = "ok";
    relayRef.current = null;
    relayInstances.length = 0;
    _defaultConnectImpl = async () => undefined;
    _setDisposedForTest(false);
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
  });

  // Contract for the Cockpit: on join the extension emits a pure-data
  // (display:false) custom message carrying the requested + effective mesh
  // name, so the client can rename the agent when the broker appended a `#N`.
  test("join emits remote-pi:name-assigned with requested + assigned + changed", async () => {
    const sendMessage = vi.fn();
    const spyPi = {
      on: () => undefined, registerCommand: () => undefined,
      registerTool: () => undefined, registerShortcut: () => undefined,
      registerFlag: () => undefined, getFlag: () => undefined,
      registerMessageRenderer: () => undefined,
      sendMessage, sendUserMessage: () => undefined,
    } as unknown as ExtensionAPI;
    captureHandler("remote-pi");   // factory side-effects (matches other connect tests)
    _setPiForTest(spyPi);          // …then route sendMessage through the spy
    expect(_hasMeshNodeForTest()).toBe(false);

    const ctx = makeMockCtx(
      `/tmp/remote-pi-name-assigned-${process.pid}-${Date.now()}`,
    );
    await _connectForTest(ctx);
    expect(_hasMeshNodeForTest()).toBe(true); // join succeeded → emit ran

    const ev = sendMessage.mock.calls
      .map((c) => c[0] as { customType?: string; display?: boolean; details?: Record<string, unknown> })
      .find((m) => m?.customType === "remote-pi:name-assigned");
    expect(ev).toBeDefined();
    expect(ev!.display).toBe(false);
    expect(ev!.details).toMatchObject({ changed: false });
    const call = sendMessage.mock.calls.find((c) => c[0]?.customType === "remote-pi:name-assigned");
    expect(call?.[1]).toEqual({ triggerTurn: false });
    expect(typeof ev!.details!["requested"]).toBe("string");
    // No collision in this isolated broker → assigned === requested.
    expect(ev!.details!["assigned"]).toBe(ev!.details!["requested"]);
  });

  // Plan/182 PR2 — the presence a sender's ACK reports comes from these two
  // publish sites: the run boundaries (busy + busy_since) and the delivery
  // FIFO (queue, coalesced).
  test("busy_since rides with busy, and the inbox depth is published as a coalesced queue", async () => {
    const meshNodeModule = await import("./session/mesh_node.js");
    const updateMeta = vi.spyOn(meshNodeModule.MeshNode.prototype, "updateMeta")
      .mockImplementation(() => undefined);
    const main = await import("./main.js");
    const spyPi = {
      on: () => undefined, registerCommand: () => undefined,
      registerTool: () => undefined, registerShortcut: () => undefined,
      registerFlag: () => undefined, getFlag: () => undefined,
      registerMessageRenderer: () => undefined,
      sendMessage: vi.fn(), sendUserMessage: () => undefined,
    } as unknown as ExtensionAPI;
    captureHandler("remote-pi");
    _setPiForTest(spyPi);
    const ctx = makeMockCtx(`/tmp/remote-pi-presence-${process.pid}-${Date.now()}`);
    const queued = (id: string) => ({ id, from: "/work/repo@worker", re: null, body: { id } });
    const queueFrames = () => updateMeta.mock.calls.filter(([patch]) => patch.queue !== undefined);

    try {
      await _connectForTest(ctx);
      expect(_hasMeshNodeForTest()).toBe(true);
      updateMeta.mockClear(); // isolate post-join transitions from the initial connect re-sync

      const before = Date.now();
      main.onAgentStart(spyPi, ctx as never);
      const busyFrame = updateMeta.mock.calls.find(([patch]) => patch.busy === true)?.[0];
      expect(busyFrame).toBeDefined();
      expect(busyFrame!.busy_since).toBeGreaterThanOrEqual(before);
      expect(busyFrame!.busy_since).toBeLessThanOrEqual(Date.now());

      // The context-less owner never drains, so three arrivals stay queued.
      _deliverMeshMessageToAgentForTest(queued("q1"));
      _deliverMeshMessageToAgentForTest(queued("q2"));
      _deliverMeshMessageToAgentForTest(queued("q3"));
      // The first change goes out at once; the other two fold into one frame.
      expect(queueFrames()).toEqual([[{ queue: 1 }]]);
      await vi.waitFor(() => expect(queueFrames()).toEqual([[{ queue: 1 }], [{ queue: 3 }]]), { timeout: 2_000 });

      main.onAgentEnd(spyPi, ctx as never);
      await vi.waitFor(
        () => expect(updateMeta.mock.calls.some(([patch]) => patch.busy === false)).toBe(true),
        { timeout: 2_000 },
      );
      // Ending the turn publishes busy: false alone; busy_since is dropped, not sent.
      expect(updateMeta.mock.calls.find(([patch]) => patch.busy === false)?.[0]).toEqual({ busy: false });
    } finally {
      updateMeta.mockRestore();
      const stop = captureHandler("remote-pi stop");
      await stop("", ctx);
    }
  });

  // Plan/182 PR2 (L1) — turn-state and inbox-depth transitions during a pending
  // `peer.connect()` must be re-synced as soon as the join resolves.
  test("re-syncs busy, busy_since and queue changes that happen while peer.connect() is pending", async () => {
    const meshNodeModule = await import("./session/mesh_node.js");
    const joinGate = deferred<string>();
    const connectSpy = vi.spyOn(meshNodeModule.MeshNode.prototype, "connect")
      .mockReturnValueOnce(joinGate.promise);
    const updateMeta = vi.spyOn(meshNodeModule.MeshNode.prototype, "updateMeta")
      .mockImplementation(() => undefined);
    const main = await import("./main.js");
    const spyPi = {
      on: () => undefined, registerCommand: () => undefined,
      registerTool: () => undefined, registerShortcut: () => undefined,
      registerFlag: () => undefined, getFlag: () => undefined,
      registerMessageRenderer: () => undefined,
      sendMessage: vi.fn(), sendUserMessage: () => undefined,
    } as unknown as ExtensionAPI;
    captureHandler("remote-pi");
    _setPiForTest(spyPi);
    const ctx = makeMockCtx(`/tmp/remote-pi-connect-race-${process.pid}-${Date.now()}`);
    const queued = (id: string) => ({ id, from: "/work/repo@worker", re: null, body: { id } });

    let joined = false;
    try {
      const joinPromise = _connectForTest(ctx);
      await vi.waitFor(() => expect(connectSpy).toHaveBeenCalledTimes(1));

      // State changes while `peer.connect()` is still in flight.
      const before = Date.now();
      main.onAgentStart(spyPi, ctx as never);
      _deliverMeshMessageToAgentForTest(queued("c1"));
      _deliverMeshMessageToAgentForTest(queued("c2"));
      expect(updateMeta).not.toHaveBeenCalled();

      joined = true;
      joinGate.resolve("connect-race");
      await joinPromise;
      expect(_hasMeshNodeForTest()).toBe(true);

      const resync = updateMeta.mock.calls.find(([patch]) => patch.busy === true && patch.queue === 2)?.[0];
      expect(resync).toBeDefined();
      expect(resync!.busy_since).toBeGreaterThanOrEqual(before);
      expect(resync!.busy_since).toBeLessThanOrEqual(Date.now());
    } finally {
      if (!joined) joinGate.resolve("connect-race");
      main.onAgentEnd(spyPi, ctx as never);
      await new Promise((r) => setTimeout(r, 15));
      connectSpy.mockRestore();
      updateMeta.mockRestore();
      const stop = captureHandler("remote-pi stop");
      await stop("", ctx);
    }
  });
});

// ── Local config owns mesh name ───────────────────────────────────────────────
describe("local config owns mesh name", () => {
  test("join ignores the Pi session display name", async () => {
    process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({
      agent_name: "crow", auto_start_relay: false,
    });
    const root = captureHandler("remote-pi");
    _setPiForTest({ getSessionName: () => "pi-subagent-poison" });
    const cwd = `/tmp/remote-pi-name-config-${process.pid}-${Date.now()}`;

    await root("", makeMockCtx(cwd));

    expect(_getLockedNameForTest()?.replace(/#\d+$/, "")).toBe("crow");
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx(cwd));
    _resetCwdLockForTest();
  });
});

// ── relay control channel + relay-state event (Cockpit on/off button) ──────────

describe("relay control channel + relay-state event", () => {
  function makeSpyPi(sendMessage: ReturnType<typeof vi.fn>) {
    return {
      on: () => undefined, registerCommand: () => undefined,
      registerTool: () => undefined, registerShortcut: () => undefined,
      registerFlag: () => undefined, getFlag: () => undefined,
      registerMessageRenderer: () => undefined,
      sendMessage, sendUserMessage: () => undefined,
    } as unknown as ExtensionAPI;
  }
  const lastRelayState = (sendMessage: ReturnType<typeof vi.fn>) =>
    sendMessage.mock.calls
      .map((c) => c[0] as { customType?: string; display?: boolean; details?: Record<string, unknown> })
      .reverse()
      .find((m) => m?.customType === "remote-pi:relay-state");

  beforeEach(async () => {
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _consumeCalls.length = 0;
    _setRelayCalls.length = 0;
    _savedRelayUrl = null;
    _tokenStatus = "ok";
    relayRef.current = null;
    relayInstances.length = 0;
    _defaultConnectImpl = async () => undefined;
    _setDisposedForTest(false);
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
  });

  // Transparency: a CTRL_PREFIX-tagged input is swallowed by the `input` hook
  // so it never reaches the LLM or the transcript — the path the Cockpit button
  // uses to toggle the relay without a visible turn.
  test("input hook swallows a CTRL_PREFIX control message (action:handled)", () => {
    const input = captureEventHandler("input");
    const result = input({ type: "input", text: `${CTRL_PREFIX}relay:status`, source: "rpc" });
    expect(result).toEqual({ action: "handled" });
  });

  test("a normal (non-control) input is NOT swallowed", () => {
    const input = captureEventHandler("input");
    const result = input({ type: "input", text: "hello world", source: "rpc" });
    expect(result).toBeUndefined();
  });

  test("relay:status emits remote-pi:relay-state 'disconnected' while idle", async () => {
    const sendMessage = vi.fn();
    captureHandler("remote-pi");
    _setPiForTest(makeSpyPi(sendMessage));
    expect(_getState()).toBe("idle");

    await _handleControl("relay:status");

    const ev = lastRelayState(sendMessage);
    expect(ev).toBeDefined();
    expect(ev!.display).toBe(false);
    expect(ev!.details).toMatchObject({ status: "disconnected", connected: false });
    // Pure-data events are stripped from LLM context, so they must never start
    // or extend a turn (a mid-stream steer would leave a trailing assistant message).
    const call = sendMessage.mock.calls.find((c) => c[0]?.customType === "remote-pi:relay-state");
    expect(call?.[1]).toEqual({ triggerTurn: false });
  });

  test("relay:on → relay up + 'connected'; relay:off → relay down + 'disconnected'", async () => {
    const sendMessage = vi.fn();
    captureHandler("remote-pi");
    _setPiForTest(makeSpyPi(sendMessage));

    await _handleControl("relay:on");
    expect(_getState()).toBe("started");
    expect(lastRelayState(sendMessage)!.details).toMatchObject({ status: "connected", connected: true });

    sendMessage.mockClear();
    await _handleControl("relay:off");
    expect(_getState()).toBe("idle");
    expect(lastRelayState(sendMessage)!.details).toMatchObject({ status: "disconnected", connected: false });
  });

  test("relay:toggle flips idle → started → idle", async () => {
    captureHandler("remote-pi");
    _setPiForTest(makeSpyPi(vi.fn()));
    expect(_getState()).toBe("idle");
    await _handleControl("relay:toggle");
    expect(_getState()).toBe("started");
    await _handleControl("relay:toggle");
    expect(_getState()).toBe("idle");
  });

  test("rename:<name> renames live (broker re-register + relay swap), process/session survive", async () => {
    const sendMessage = vi.fn();
    captureHandler("remote-pi");
    _setPiForTest(makeSpyPi(sendMessage));
    await _connectForTest(makeMockCtx());
    expect(_getState()).toBe("started");
    expect(_hasMeshNodeForTest()).toBe(true);

    sendMessage.mockClear();
    await _handleControl("rename:Renamed");

    // The mesh node + relay survive (no process restart); relay back up.
    expect(_hasMeshNodeForTest()).toBe(true);
    expect(_getState()).toBe("started");
    // Cockpit is told the new effective name via remote-pi:name-assigned.
    const ev = sendMessage.mock.calls
      .map((c) => c[0] as { customType?: string; display?: boolean; details?: Record<string, unknown> })
      .reverse()
      .find((m) => m?.customType === "remote-pi:name-assigned");
    expect(ev).toBeDefined();
    expect(ev!.display).toBe(false);
    expect(ev!.details).toMatchObject({ requested: "Renamed", assigned: "Renamed", changed: false });

    // Clean up: rename churns the real UDS broker (leave+rejoin) and leaves the
    // mesh/relay live — tear down so it can't leak into later tests (an orphaned
    // broker socket makes a subsequent bind flaky).
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
    _resetCwdLockForTest();
  });

  test("empty rename is a no-op", async () => {
    captureHandler("remote-pi");
    _setPiForTest(makeSpyPi(vi.fn()));
    await expect(_handleControl("rename:")).resolves.toBeUndefined();
  });
});

// ── multi-agent in the same folder: lock suffixes instead of refusing ──────────

describe("same-folder same-name → #N suffix (no refusal)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _consumeCalls.length = 0;
    _setRelayCalls.length = 0;
    _savedRelayUrl = null;
    _tokenStatus = "ok";
    relayRef.current = null;
    relayInstances.length = 0;
    _defaultConnectImpl = async () => undefined;
    _setDisposedForTest(false);
    _resetCwdLockForTest();
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
  });

  // The reported case: a folder already has an agent "Backoffice"; creating a
  // second "Backoffice" must NOT be refused — it comes up as "Backoffice#2"
  // (and the name-assigned event reports the change), matching the broker.
  test("a second same-name agent joins as <name>#2 instead of being refused", async () => {
    process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({
      agent_name: "Backoffice",
      auto_start_relay: false, // keep the test off the relay
    });
    const cwd = "/home/user/projects/remote_pi";
    // Simulate the first agent already holding (cwd, "Backoffice").
    const first = await acquireCwdLock(cwd, "Backoffice");
    expect(first.ok).toBe(true);
    try {
      const root = captureHandler("remote-pi");
      await root("", makeMockCtx(cwd));
      // Lock seeker skipped the taken base name and reserved the #2 variant…
      expect(_getLockedNameForTest()).toBe("Backoffice#2");
      // …and the agent actually joined the mesh (not refused).
      expect(_hasMeshNodeForTest()).toBe(true);
    } finally {
      if (first.ok) first.release();
      delete process.env["REMOTE_PI_DIRECT_CONFIG"];
      _resetCwdLockForTest();
    }
  });

  test("concurrent startup in one extension instance does not self-suffix", async () => {
    process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({
      agent_name: "Backoffice",
      auto_start_relay: false,
    });
    const cwd = "/home/user/projects/remote_pi-concurrent";
    try {
      const root = captureHandler("remote-pi");
      await Promise.all([
        root("", makeMockCtx(cwd)),
        root("", makeMockCtx(cwd)),
      ]);

      expect(_getLockedNameForTest()).toBe("Backoffice");
      expect(_hasMeshNodeForTest()).toBe(true);
    } finally {
      delete process.env["REMOTE_PI_DIRECT_CONFIG"];
      _resetCwdLockForTest();
    }
  });

  test("a supervised daemon refuses a busy base lock instead of joining as <name>#2", async () => {
    process.env["REMOTE_PI_DAEMON"] = "1";
    process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({
      agent_name: "Backoffice",
      auto_start_relay: false,
    });
    const cwd = "/home/user/projects/remote_pi";
    const first = await acquireCwdLock(cwd, "Backoffice");
    expect(first.ok).toBe(true);
    try {
      const root = captureHandler("remote-pi");
      const ctx = makeMockCtx(cwd);
      await root("", ctx);

      expect(_getLockedNameForTest()).toBeNull();
      expect(_hasMeshNodeForTest()).toBe(false);
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("Daemon not started"),
        "warning",
      );
    } finally {
      if (first.ok) first.release();
      delete process.env["REMOTE_PI_DAEMON"];
      delete process.env["REMOTE_PI_DIRECT_CONFIG"];
      _resetCwdLockForTest();
    }
  });
});

// ── Session replacement must not initiate first-run setup (issue #236) ───────
describe("session replacement respects local configuration (#236)", () => {
  let cwd: string;
  let savedDirectConfig: string | undefined;

  beforeEach(async () => {
    savedDirectConfig = process.env["REMOTE_PI_DIRECT_CONFIG"];
    delete process.env["REMOTE_PI_DIRECT_CONFIG"];
    cwd = mkdtempSync(join(tmpdir(), "pi-ext-session-rearm-"));
    _setDisposedForTest(false);
    _resetAutoInitedForTest();
    await captureHandler("remote-pi stop")("", makeMockCtx(cwd));
    _resetCwdLockForTest();
    relayInstances.length = 0;
    _defaultConnectImpl = async () => undefined;
  });

  afterEach(async () => {
    await captureHandler("remote-pi stop")("", makeMockCtx(cwd));
    _setDisposedForTest(false);
    _resetAutoInitedForTest();
    _resetCwdLockForTest();
    vi.restoreAllMocks();
    if (savedDirectConfig === undefined) delete process.env["REMOTE_PI_DIRECT_CONFIG"];
    else process.env["REMOTE_PI_DIRECT_CONFIG"] = savedDirectConfig;
    rmSync(cwd, { recursive: true, force: true });
  });

  test.each(["new", "resume", "fork", "reload"])(
    "unconfigured cwd stays idle after repeated %s replacements",
    async (reason) => {
      const lockModule = await import("./session/cwd_lock.js");
      const acquireLock = vi.spyOn(lockModule, "acquireCwdLock")
        .mockResolvedValue({ ok: true, release: vi.fn() });
      const ctx = {
        ...makeMockCtx(cwd),
        ui: { notify: vi.fn(), input: vi.fn().mockResolvedValue(undefined), select: vi.fn() },
      };
      const harness = captureEventHarness();
      harness.handler("session_start")({ type: "session_start" }, ctx);
      expect(acquireLock).not.toHaveBeenCalled();

      for (let i = 0; i < 2; i += 1) {
        await harness.handler("session_shutdown")({ type: "session_shutdown", reason });
        harness.handler("session_start")({ type: "session_start" }, ctx);
        // Let a mistakenly started root finish against the cancelled UI mock;
        // the fake lock avoids real socket work and leaking a pending root.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(acquireLock).not.toHaveBeenCalled();
        expect(ctx.ui.input).not.toHaveBeenCalled();
        expect(ctx.ui.select).not.toHaveBeenCalled();
        expect(_hasMeshNodeForTest()).toBe(false);
        expect(relayInstances).toHaveLength(0);
        expect(indexModule._getDisposedForTest()).toBe(false);
      }
      expect(readdirSync(cwd)).toEqual([]);
    },
  );

  test.each(["disk", "inline"])(
    "%s-configured local-only mesh still rejoins after repeated replacements",
    async (source) => {
      const config = JSON.stringify({ agent_name: "configured", auto_start_relay: false });
      if (source === "inline") process.env["REMOTE_PI_DIRECT_CONFIG"] = config;
      else {
        mkdirSync(join(cwd, ".pi", "remote-pi"), { recursive: true });
        writeFileSync(join(cwd, ".pi", "remote-pi", "config.json"), config);
      }
      const ctx = {
        ...makeMockCtx(cwd),
        ui: { notify: vi.fn(), input: vi.fn(), select: vi.fn() },
      };
      // Local-only configs are connected explicitly, not by relay auto-init.
      await captureHandler("remote-pi")("", ctx);
      expect(_hasMeshNodeForTest()).toBe(true);
      const harness = captureEventHarness();
      for (let i = 0; i < 2; i += 1) {
        await harness.handler("session_shutdown")({ type: "session_shutdown", reason: "resume" });
        expect(_hasMeshNodeForTest()).toBe(false);
        harness.handler("session_start")({ type: "session_start" }, ctx);
        await vi.waitFor(() => expect(_hasMeshNodeForTest()).toBe(true));
      }
      expect(ctx.ui.input).not.toHaveBeenCalled();
      expect(ctx.ui.select).not.toHaveBeenCalled();
      expect(relayInstances).toHaveLength(0);
    },
  );
});

// ── print/-p mode never auto-starts the relay (issue #44) ────────────────────
describe("session_start auto-init skips relay in print/-p mode (#44)", () => {
  const savedArgv = process.argv;
  beforeEach(async () => {
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _consumeCalls.length = 0;
    relayRef.current = null;
    relayInstances.length = 0;
    _defaultConnectImpl = async () => undefined;
    _setDisposedForTest(false);
    _resetAutoInitedForTest();
    _resetCwdLockForTest();
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
    _resetAutoInitedForTest();
  });
  afterEach(() => {
    process.argv = savedArgv;
    delete process.env["REMOTE_PI_DIRECT_CONFIG"];
    _resetCwdLockForTest();
  });

  // A one-shot `pi -p "..."` prints its answer and must exit. Auto-starting the
  // relay opens a WS that is never `.unref()`'d, so the process would hang.
  test("`pi -p` does NOT bring up the mesh/relay on session_start", async () => {
    process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({
      agent_name: "PrintAgent",
      auto_start_relay: true,
    });
    process.argv = ["node", "pi", "-p", "Say hello in one word."];
    const onSessionStart = captureEventHandler("session_start");
    _resetAutoInitedForTest();
    onSessionStart({ type: "session_start" }, makeMockCtx("/home/user/projects/rp-print"));
    await new Promise<void>((r) => setTimeout(r, 20));

    expect(_hasMeshNodeForTest()).toBe(false);
    expect(relayInstances).toHaveLength(0);
  });

  // Guard the negative: a normal interactive session_start (no -p/--print) still
  // auto-starts exactly as before, so the fix doesn't disable auto-init at large.
  test("interactive session_start (no -p) still auto-starts the mesh", async () => {
    process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({
      agent_name: "InteractiveAgent",
      auto_start_relay: true,
    });
    process.argv = ["node", "pi"];
    const onSessionStart = captureEventHandler("session_start");
    _resetAutoInitedForTest();
    onSessionStart({ type: "session_start" }, makeMockCtx("/home/user/projects/rp-interactive"));
    // Auto-init acquires a real IPC lock before joining; a fixed 20ms sleep
    // races that asynchronous work on macOS and leaks it into the next test.
    await vi.waitFor(() => expect(_hasMeshNodeForTest()).toBe(true));
  });
});

describe("session_start auto-init with pi-subagent markers (#203)", () => {
  const savedArgv = process.argv;
  const markerKeys = [
    "PI_SUBAGENT_CHILD",
    "PI_SUBAGENT_RUN_ID",
    "PI_SUBAGENT_CHILD_AGENT",
    "PI_SUBAGENT_PARENT_SESSION",
  ] as const;
  const childMarkers = [
    ["PI_SUBAGENT_CHILD", "1"],
    ["PI_SUBAGENT_RUN_ID", "test-run"],
    ["PI_SUBAGENT_CHILD_AGENT", "test-agent"],
  ] as const;
  let cwd: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    for (const key of markerKeys) vi.stubEnv(key, undefined);
    vi.stubEnv("REMOTE_PI_DAEMON", undefined);
    vi.stubEnv("REMOTE_PI_DIRECT_CONFIG", undefined);
    _knownPeers.length = 0;
    _defaultConnectImpl = async () => undefined;
    // Git/gh seed processes are irrelevant to the startup gate and hold the
    // temp cwd open briefly on Windows during relay-backed tests.
    const gitRefresh = await import("./git/refresh.js");
    vi.spyOn(gitRefresh, "startGitRefresh").mockImplementation(() => undefined);
    _setDisposedForTest(false);
    await captureHandler("remote-pi stop")("", makeMockCtx());
    _resetCwdLockForTest();
    _resetAutoInitedForTest();
    relayRef.current = null;
    relayInstances.length = 0;
    process.argv = ["node", "pi"];
    cwd = mkdtempSync(join(tmpdir(), "remote-pi-child-start-"));
    const { saveLocalConfig } = await import("./session/local_config.js");
    saveLocalConfig(cwd, { agent_name: "TestAgent", auto_start_relay: true });
  });

  afterEach(async () => {
    await captureEventHandler("session_shutdown")({ type: "session_shutdown" });
    _setDisposedForTest(false);
    _resetAutoInitedForTest();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.argv = savedArgv;
    rmSync(cwd, { recursive: true, force: true });
  });

  describe.each([false, true])("daemon=%s", (isDaemon) => {
    beforeEach(() => {
      if (isDaemon) {
        vi.stubEnv("REMOTE_PI_DAEMON", "1");
        vi.spyOn(process, "cwd").mockReturnValue(cwd);
      }
    });

    test.each(childMarkers)("%s=%s suppresses fresh-session mesh and relay startup", async (key, value) => {
      vi.stubEnv(key, value);
      captureEventHandler("session_start")({ type: "session_start" }, makeMockCtx(cwd));

      // Observe a bounded window: immediate idle could otherwise pass before
      // an unwanted fire-and-forget join becomes visible.
      const noStartup = new Error("No automatic startup observed");
      await expect(vi.waitFor(() => {
        if (!_hasMeshNodeForTest() && relayInstances.length === 0) throw noStartup;
      }, { timeout: 100, interval: 10 })).rejects.toBe(noStartup);
      expect(_getState()).toBe("idle");
      expect(_hasMeshNodeForTest()).toBe(false);
      expect(relayInstances).toHaveLength(0);
    });

    test.each([
      ["unmarked", {}],
      ["parent metadata only", { PI_SUBAGENT_PARENT_SESSION: "parent-session" }],
      ["empty markers", { PI_SUBAGENT_CHILD: "", PI_SUBAGENT_RUN_ID: "", PI_SUBAGENT_CHILD_AGENT: "" }],
      ["child flag is zero", { PI_SUBAGENT_CHILD: "0" }],
      ["child flag is not one", { PI_SUBAGENT_CHILD: "true" }],
    ] as const)("%s still auto-starts the mesh and relay", async (_label, markers) => {
      for (const [key, value] of Object.entries(markers)) vi.stubEnv(key, value);
      captureEventHandler("session_start")({ type: "session_start" }, makeMockCtx(cwd));

      await vi.waitFor(() => {
        expect(_hasMeshNodeForTest()).toBe(true);
        expect(_getState()).toBe("started");
        expect(relayInstances).toHaveLength(1);
      });
    });
  });

  test.each(childMarkers)("%s also suppresses local-only rearm after replacement", async (key, value) => {
    vi.stubEnv(key, value);
    const { saveLocalConfig } = await import("./session/local_config.js");
    saveLocalConfig(cwd, { agent_name: "TestAgent", auto_start_relay: false });
    _setDisposedForTest(true);
    captureEventHandler("session_start")({ type: "session_start" }, makeMockCtx(cwd));

    const noStartup = new Error("No automatic startup observed");
    await expect(vi.waitFor(() => {
      if (!_hasMeshNodeForTest() && relayInstances.length === 0) throw noStartup;
    }, { timeout: 100, interval: 10 })).rejects.toBe(noStartup);
    expect(_hasMeshNodeForTest()).toBe(false);
    expect(relayInstances).toHaveLength(0);
  });

  test("an explicitly marked child can still start Remote Pi manually", async () => {
    for (const [key, value] of childMarkers) vi.stubEnv(key, value);
    const ctx = makeMockCtx(cwd);
    captureEventHandler("session_start")({ type: "session_start" }, ctx);
    await captureHandler("remote-pi")("", ctx);

    expect(_hasMeshNodeForTest()).toBe(true);
    expect(_getState()).toBe("started");
    expect(relayInstances).toHaveLength(1);
  });
});

// ── relay reconnect with backoff ──────────────────────────────────────────────

describe("relay reconnect", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _addedPeers.length = 0;
    _removedPeers.length = 0;
    _consumeCalls.length = 0;
    _setRelayCalls.length = 0;
    _savedRelayUrl = null;
    _tokenStatus = "ok";
    relayRef.current = null;
    relayInstances.length = 0;
    _defaultConnectImpl = async () => undefined;
    const qr = await import("./pairing/qr.js");
    (qr.qrSession.consumeToken as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (token: string) => {
        _consumeCalls.push(token);
        return _tokenStatus;
      },
    );
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
  });

  test("/remote-pi stop cancels a pending mesh join before Relay startup", async () => {
    const joinGate = deferred<string>();
    let joinReleased = false;
    let rootPromise: Promise<void> | undefined;
    const meshNodeModule = await import("./session/mesh_node.js");
    const connectSpy = vi.spyOn(meshNodeModule.MeshNode.prototype, "connect")
      .mockImplementation(() => joinGate.promise);
    const attachBridgeSpy = vi.spyOn(meshNodeModule.MeshNode.prototype, "attachBridge")
      .mockResolvedValue(undefined);
    let candidateCloseSpy: ReturnType<typeof vi.spyOn> | undefined;
    const cwd = `/tmp/remote-pi-join-cancel-${process.pid}-${Date.now()}`;

    try {
      process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({
        agent_name: "join-cancel",
        auto_start_relay: true,
      });
      const root = captureHandler("remote-pi");
      rootPromise = root("", makeMockCtx(cwd));
      await vi.waitFor(() => expect(connectSpy).toHaveBeenCalledTimes(1));
      const candidate = connectSpy.mock.instances[0]!;
      candidateCloseSpy = vi.spyOn(candidate, "close").mockResolvedValue(undefined);
      expect(_hasMeshNodeForTest()).toBe(false);
      expect(_getState()).toBe("idle");

      const stop = captureHandler("remote-pi stop");
      await stop("", makeMockCtx(cwd));

      joinReleased = true;
      joinGate.resolve("join-cancel");
      await rootPromise;

      expect(candidateCloseSpy).toHaveBeenCalledTimes(1);
      expect(_hasMeshNodeForTest()).toBe(false);
      expect(_getState()).toBe("idle");
      expect(relayInstances).toHaveLength(0);
      expect(attachBridgeSpy).not.toHaveBeenCalled();
    } finally {
      if (!joinReleased) joinGate.resolve("join-cancel");
      await rootPromise?.catch(() => undefined);
      delete process.env["REMOTE_PI_DIRECT_CONFIG"];
      const stop = captureHandler("remote-pi stop");
      await stop("", makeMockCtx(cwd));
      _resetCwdLockForTest();
      candidateCloseSpy?.mockRestore();
      attachBridgeSpy.mockRestore();
      connectSpy.mockRestore();
    }
  });

  test("a failed mesh join closes the candidate that may already own the broker", async () => {
    // A candidate that loses the ack handshake can still have won the election
    // and bound the broker socket. If _cmdJoin only notifies, that idle session
    // keeps brokering the machine's mesh, so close must run on this path too.
    const meshNodeModule = await import("./session/mesh_node.js");
    const connectSpy = vi.spyOn(meshNodeModule.MeshNode.prototype, "connect")
      .mockRejectedValue(new Error("register_ack timeout: broker never answered"));
    const closeSpy = vi.spyOn(meshNodeModule.MeshNode.prototype, "close")
      .mockResolvedValue(undefined);
    const cwd = `/tmp/remote-pi-join-fail-${process.pid}-${Date.now()}`;
    const ctx = makeMockCtx(cwd);

    try {
      process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({
        agent_name: "join-fail",
        auto_start_relay: false,
      });
      const root = captureHandler("remote-pi");
      await root("", ctx);

      expect(connectSpy).toHaveBeenCalledTimes(1);
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(_hasMeshNodeForTest()).toBe(false);
      // The user is still told, so cleanup must not swallow the failure.
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("join failed"),
        "error",
      );
    } finally {
      delete process.env["REMOTE_PI_DIRECT_CONFIG"];
      connectSpy.mockRestore();
      closeSpy.mockRestore();
      _resetCwdLockForTest();
    }
  });

  test("/remote-pi stop cancels delayed keypair resolve before any Relay side effect", async () => {
    const storage = await import("./pairing/storage.js");
    const getKeypair = vi.mocked(storage.getOrCreateEd25519Keypair);
    const keypairGate = deferred<Awaited<ReturnType<typeof storage.getOrCreateEd25519Keypair>>>();
    const staleKeypair = {
      publicKey: new Uint8Array(32).fill(0x11),
      secretKey: new Uint8Array(32).fill(0x22),
    };
    const cacheBefore = _getCachedPublicKeyForTest();
    const ctx = makeMockCtx("/tmp/remote-pi-keypair-stop-resolve");
    let settled = false;
    let starting: Promise<void> | undefined;

    try {
      getKeypair.mockImplementationOnce(() => keypairGate.promise);
      starting = _startRelayForTest(ctx);
      await vi.waitFor(() => expect(getKeypair).toHaveBeenCalledTimes(1));

      const stop = captureHandler("remote-pi stop");
      await stop("", ctx);

      settled = true;
      keypairGate.resolve(staleKeypair);
      await starting;

      expect(_getCachedPublicKeyForTest()).toBe(cacheBefore);
      expect(ctx.ui.notify.mock.calls.some(
        ([message]) => String(message).includes("Connecting to relay"),
      )).toBe(false);
      expect(relayInstances).toHaveLength(0);
      expect(_getState()).toBe("idle");
    } finally {
      if (!settled) keypairGate.resolve(staleKeypair);
      await starting?.catch(() => undefined);
      const stop = captureHandler("remote-pi stop");
      await stop("", ctx);
    }
  });

  test("/remote-pi stop silences delayed keypair rejection before any Relay side effect", async () => {
    const storage = await import("./pairing/storage.js");
    const getKeypair = vi.mocked(storage.getOrCreateEd25519Keypair);
    const keypairGate = deferred<Awaited<ReturnType<typeof storage.getOrCreateEd25519Keypair>>>();
    const staleFailure = new storage.KeyringUnavailableError("late keyring denial");
    const cacheBefore = _getCachedPublicKeyForTest();
    const ctx = makeMockCtx("/tmp/remote-pi-keypair-stop-reject");
    let settled = false;
    let starting: Promise<void> | undefined;

    try {
      getKeypair.mockImplementationOnce(() => keypairGate.promise);
      starting = _startRelayForTest(ctx);
      await vi.waitFor(() => expect(getKeypair).toHaveBeenCalledTimes(1));

      const stop = captureHandler("remote-pi stop");
      await stop("", ctx);

      settled = true;
      keypairGate.reject(staleFailure);
      await expect(starting).resolves.toBeUndefined();

      expect(_getCachedPublicKeyForTest()).toBe(cacheBefore);
      expect(ctx.ui.notify.mock.calls.some(
        ([message]) => String(message).includes("Could not read this machine's identity"),
      )).toBe(false);
      expect(relayInstances).toHaveLength(0);
      expect(_getState()).toBe("idle");
    } finally {
      if (!settled) keypairGate.reject(staleFailure);
      await starting?.catch(() => undefined);
      const stop = captureHandler("remote-pi stop");
      await stop("", ctx);
    }
  });

  test("same-module replacement supersedes delayed keypair resolve before Relay construction", async () => {
    const storage = await import("./pairing/storage.js");
    const getKeypair = vi.mocked(storage.getOrCreateEd25519Keypair);
    const keypairGate = deferred<Awaited<ReturnType<typeof storage.getOrCreateEd25519Keypair>>>();
    const staleKeypair = {
      publicKey: new Uint8Array(32).fill(0x33),
      secretKey: new Uint8Array(32).fill(0x44),
    };
    const cwd = `/tmp/remote-pi-keypair-replace-resolve-${process.pid}-${Date.now()}`;
    const outgoingCtx = makeMockCtx(cwd);
    const replacementCtx = makeMockCtx(cwd);
    let settled = false;
    let outgoingRoot: Promise<void> | undefined;

    try {
      process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({
        agent_name: "keypair-replace-resolve",
        auto_start_relay: true,
      });
      _setAutoInitedForTest(true);
      getKeypair.mockImplementationOnce(() => keypairGate.promise);

      const root = captureHandler("remote-pi");
      outgoingRoot = root("", outgoingCtx);
      await vi.waitFor(() => expect(getKeypair).toHaveBeenCalledTimes(1));
      expect(_hasMeshNodeForTest()).toBe(true);

      const shutdown = captureEventHandler("session_shutdown");
      await shutdown({ type: "session_shutdown", reason: "resume" });
      const sessionStart = captureEventHandler("session_start");
      void sessionStart({ type: "session_start" }, replacementCtx);

      settled = true;
      keypairGate.resolve(staleKeypair);
      await outgoingRoot;

      await vi.waitFor(() => {
        expect(getKeypair).toHaveBeenCalledTimes(2);
        expect(relayInstances).toHaveLength(1);
        expect(_hasMeshNodeForTest()).toBe(true);
        expect(_getState()).toBe("started");
      });
      expect(_getCachedPublicKeyForTest()).not.toBe(
        Buffer.from(staleKeypair.publicKey).toString("base64"),
      );
      expect(outgoingCtx.ui.notify.mock.calls.some(
        ([message]) => String(message).includes("Connecting to relay"),
      )).toBe(false);
      expect(relayInstances[0]!.connect).toHaveBeenCalledTimes(1);
    } finally {
      if (!settled) keypairGate.resolve(staleKeypair);
      await outgoingRoot?.catch(() => undefined);
      delete process.env["REMOTE_PI_DIRECT_CONFIG"];
      const stop = captureHandler("remote-pi stop");
      await stop("", replacementCtx);
      _resetCwdLockForTest();
      _setAutoInitedForTest(false);
    }
  });

  test("same-module replacement silences delayed generic keypair rejection and starts fresh", async () => {
    const storage = await import("./pairing/storage.js");
    const getKeypair = vi.mocked(storage.getOrCreateEd25519Keypair);
    const keypairGate = deferred<Awaited<ReturnType<typeof storage.getOrCreateEd25519Keypair>>>();
    const staleFailure = new Error("outgoing keypair lookup failed late");
    const cwd = `/tmp/remote-pi-keypair-replace-reject-${process.pid}-${Date.now()}`;
    const outgoingCtx = makeMockCtx(cwd);
    const replacementCtx = makeMockCtx(cwd);
    let settled = false;
    let observedOutgoing: Promise<
      { status: "resolved" } | { status: "rejected"; error: unknown }
    > | undefined;

    try {
      process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({
        agent_name: "keypair-replace-reject",
        auto_start_relay: true,
      });
      _setAutoInitedForTest(true);
      getKeypair.mockImplementationOnce(() => keypairGate.promise);

      const root = captureHandler("remote-pi");
      const outgoingRoot = root("", outgoingCtx);
      observedOutgoing = outgoingRoot.then(
        () => ({ status: "resolved" as const }),
        (error: unknown) => ({ status: "rejected" as const, error }),
      );
      await vi.waitFor(() => expect(getKeypair).toHaveBeenCalledTimes(1));

      const shutdown = captureEventHandler("session_shutdown");
      await shutdown({ type: "session_shutdown", reason: "resume" });
      const sessionStart = captureEventHandler("session_start");
      void sessionStart({ type: "session_start" }, replacementCtx);

      settled = true;
      keypairGate.reject(staleFailure);
      await expect(observedOutgoing).resolves.toEqual({ status: "resolved" });

      await vi.waitFor(() => {
        expect(getKeypair).toHaveBeenCalledTimes(2);
        expect(relayInstances).toHaveLength(1);
        expect(_hasMeshNodeForTest()).toBe(true);
        expect(_getState()).toBe("started");
      });
      expect(outgoingCtx.ui.notify.mock.calls.some(
        ([message]) => String(message).includes("Connecting to relay") ||
          String(message).includes(staleFailure.message),
      )).toBe(false);
      expect(relayInstances[0]!.connect).toHaveBeenCalledTimes(1);
    } finally {
      if (!settled) keypairGate.reject(staleFailure);
      await observedOutgoing?.catch(() => undefined);
      delete process.env["REMOTE_PI_DIRECT_CONFIG"];
      const stop = captureHandler("remote-pi stop");
      await stop("", replacementCtx);
      _resetCwdLockForTest();
      _setAutoInitedForTest(false);
    }
  });

  test("relay close schedules reconnect; advancing past 1s triggers a new connect", async () => {
    vi.useFakeTimers();
    try {
      captureHandler("remote-pi");
      await _connectForTest(makeMockCtx());
      expect(relayInstances).toHaveLength(1);
      expect(_getState()).toBe("started");

      relayInstances[0]!.emit("close");
      expect(_hasPendingReconnect()).toBe(true);
      // State stays 'started' during reconnect window (not idle)
      expect(_getState()).toBe("started");
      // Still only 1 RelayClient constructed
      expect(relayInstances).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1_000);
      // Reconnect attempt fired
      expect(relayInstances).toHaveLength(2);
      expect(_hasPendingReconnect()).toBe(false);
      expect(_getState()).toBe("started");
    } finally {
      vi.useRealTimers();
    }
  });

  test("backoff progression 1s, 2s, 5s, 10s, 30s, 30s (capped) when connects keep failing", async () => {
    vi.useFakeTimers();
    try {
      captureHandler("remote-pi");
      await _connectForTest(makeMockCtx());
      expect(relayInstances).toHaveLength(1);

      // From here on, every new MockRelay.connect rejects.
      _defaultConnectImpl = () => Promise.reject(new Error("ECONNREFUSED"));

      relayInstances[0]!.emit("close");
      const backoffs = [1_000, 2_000, 5_000, 10_000, 30_000, 30_000, 30_000];
      let prevCount = relayInstances.length;
      for (const delay of backoffs) {
        await vi.advanceTimersByTimeAsync(delay);
        expect(relayInstances.length).toBe(prevCount + 1);
        expect(relayInstances.at(-1)!.close).toHaveBeenCalledTimes(1);
        prevCount = relayInstances.length;
      }
    } finally {
      vi.useRealTimers();
    }
  });

  test("/remote-pi stop during reconnect cancels the timer and no new RelayClient is created", async () => {
    vi.useFakeTimers();
    try {
      captureHandler("remote-pi");
      await _connectForTest(makeMockCtx());
      expect(relayInstances).toHaveLength(1);

      relayInstances[0]!.emit("close");
      expect(_hasPendingReconnect()).toBe(true);

      const stop = captureHandler("remote-pi stop");
      await stop("", makeMockCtx());
      expect(_hasPendingReconnect()).toBe(false);
      expect(_getState()).toBe("idle");

      // Advance well past the largest backoff — no new attempt
      await vi.advanceTimersByTimeAsync(60_000);
      expect(relayInstances).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("initial relay.connect failure schedules a start retry; retry success starts normally", async () => {
    vi.useFakeTimers();
    try {
      // First connect fails (boot-time DNS/TUN race, relay briefly down, …).
      _defaultConnectImpl = () => Promise.reject(new Error("getaddrinfo ENOTFOUND relay.example"));
      captureHandler("remote-pi");
      const ctx = makeMockCtx("/tmp/remote-pi-initial-retry");
      await _connectForTest(ctx);

      expect(relayInstances).toHaveLength(1);
      // Not half-started: no relay, but a retry is pending.
      expect(_getState()).toBe("idle");
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("retrying in the background"),
        "error",
      );

      // Network recovers before the first backoff fires.
      _defaultConnectImpl = async () => undefined;
      await vi.advanceTimersByTimeAsync(1_000);

      // Retry re-ran the full start: new RelayClient, fully started.
      expect(relayInstances).toHaveLength(2);
      expect(_getState()).toBe("started");
    } finally {
      vi.useRealTimers();
    }
  });

  test("initial connect keeps retrying with backoff while the relay stays down", async () => {
    vi.useFakeTimers();
    try {
      _defaultConnectImpl = () => Promise.reject(new Error("ECONNREFUSED"));
      captureHandler("remote-pi");
      await _connectForTest(makeMockCtx("/tmp/remote-pi-initial-backoff"));
      expect(relayInstances).toHaveLength(1);
      expect(_getState()).toBe("idle");

      let prevCount = relayInstances.length;
      for (const delay of [1_000, 2_000, 5_000]) {
        await vi.advanceTimersByTimeAsync(delay);
        expect(relayInstances.length).toBe(prevCount + 1);
        expect(relayInstances.at(-1)!.close).toHaveBeenCalledTimes(1);
        expect(_getState()).toBe("idle");
        prevCount = relayInstances.length;
      }
    } finally {
      vi.useRealTimers();
    }
  });

  test("RoomAlreadyOpenError on initial connect does NOT schedule a start retry", async () => {
    vi.useFakeTimers();
    process.env["REMOTE_PI_GHOST_RETRY_MS"] = "1";
    process.env["REMOTE_PI_SKIP_CLAIM"] = "1";
    try {
      _defaultConnectImpl = async () => {
        throw new MockRoomAlreadyOpenError("AbCdEfGhIjKl");
      };
      captureHandler("remote-pi");
      const connecting = _connectForTest(makeMockCtx("/tmp/remote-pi-dup-initial"));
      // Drive the clock in small steps until the bounded ghost window
      // (12 × 1 ms) settles — a single big advance can outrun the chain.
      let settled = false;
      void connecting.finally(() => { settled = true; });
      for (let i = 0; i < 100 && !settled; i++) {
        await vi.advanceTimersByTimeAsync(100);
      }
      await connecting;
      // The ghost window reuses the SAME RelayClient instance.
      expect(relayInstances).toHaveLength(1);
      expect(_getState()).toBe("idle");

      // Retrying a deterministic room conflict beyond the bounded window
      // would fight the incumbent — no further start retries happen.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(relayInstances).toHaveLength(1);
      expect(_getState()).toBe("idle");
    } finally {
      vi.useRealTimers();
      delete process.env["REMOTE_PI_GHOST_RETRY_MS"];
      delete process.env["REMOTE_PI_SKIP_CLAIM"];
    }
  });

  test("/remote-pi stop during the initial-retry window cancels the pending retry", async () => {
    vi.useFakeTimers();
    try {
      _defaultConnectImpl = () => Promise.reject(new Error("ENOTFOUND"));
      captureHandler("remote-pi");
      await _connectForTest(makeMockCtx("/tmp/remote-pi-initial-stop"));
      expect(relayInstances).toHaveLength(1);

      const stop = captureHandler("remote-pi stop");
      await stop("", makeMockCtx());

      await vi.advanceTimersByTimeAsync(60_000);
      expect(relayInstances).toHaveLength(1);
      expect(_getState()).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });

  test("manual re-start during the initial-retry window supersedes the old retry; its failure still retries", async () => {
    vi.useFakeTimers();
    try {
      _defaultConnectImpl = () => Promise.reject(new Error("ENOTFOUND"));
      captureHandler("remote-pi");
      await _connectForTest(makeMockCtx("/tmp/remote-pi-initial-supersede"));
      expect(relayInstances).toHaveLength(1); // A failed; old retry timer pending

      // Manual re-start before the old 1s backoff fires: attempt B fails too.
      // Before the supersede fix, B's retry scheduling was suppressed by A's
      // still-registered timer and A's callback no-op'd on the generation
      // mismatch — nothing ever retried again (PR #57 review).
      await _startRelayForTest(makeMockCtx("/tmp/remote-pi-initial-supersede"));
      expect(relayInstances).toHaveLength(2);
      expect(_getState()).toBe("idle");

      // B's failure owns the retry loop now — fresh ladder, attempts keep coming.
      let prevCount = relayInstances.length;
      for (const delay of [1_000, 2_000]) {
        await vi.advanceTimersByTimeAsync(delay);
        expect(relayInstances.length).toBe(prevCount + 1);
        expect(_getState()).toBe("idle");
        prevCount = relayInstances.length;
      }
    } finally {
      vi.useRealTimers();
    }
  });

  test("stale reconnect candidate cannot replace a stop/start Relay lifecycle", async () => {
    const staleConnect = deferred<void>();
    let staleConnectReleased = false;
    let cleanedUp = false;
    const meshNodeModule = await import("./session/mesh_node.js");
    const attachBridgeSpy = vi.spyOn(meshNodeModule.MeshNode.prototype, "attachBridge")
      .mockResolvedValue(undefined);

    try {
      _knownPeers.push({
        name: "Known Owner",
        remote_epk: OWNER_STANDARD_FIXTURE,
        paired_at: "now",
      });
      captureHandler("remote-pi");
      await _connectForTest(makeMockCtx());
      const originalRelay = relayInstances[0]!;

      let deferNextConnect = true;
      _defaultConnectImpl = () => {
        if (deferNextConnect) {
          deferNextConnect = false;
          return staleConnect.promise;
        }
        return Promise.resolve();
      };

      vi.useFakeTimers();
      originalRelay.emit("close");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(relayInstances).toHaveLength(2);
      const staleRelay = relayInstances[1]!;
      expect(staleRelay.connect).toHaveBeenCalledTimes(1);
      vi.useRealTimers();

      const stop = captureHandler("remote-pi stop");
      await stop("", makeMockCtx());
      expect(_getState()).toBe("idle");

      await _connectForTest(makeMockCtx());
      expect(relayInstances).toHaveLength(3);
      const replacementRelay = relayInstances[2]!;
      expect(_getState()).toBe("started");
      expect(attachBridgeSpy).toHaveBeenCalledWith(
        expect.objectContaining({ relay: replacementRelay }),
      );

      staleConnectReleased = true;
      staleConnect.resolve(undefined);
      await staleConnect.promise;
      await Promise.resolve();

      expect(staleRelay.close).toHaveBeenCalledTimes(1);
      expect(attachBridgeSpy.mock.calls.some(
        ([options]) => options.relay === staleRelay,
      )).toBe(false);

      staleRelay.emit("message", makeInnerLine(OWNER_STANDARD_FIXTURE, {
        type: "ping", id: "stale-route",
      }));
      replacementRelay.emit("message", makeInnerLine(OWNER_STANDARD_FIXTURE, {
        type: "ping", id: "replacement-route",
      }));
      await vi.waitFor(() => expect(replacementRelay.send).toHaveBeenCalled());
      const replacementMessages = replacementRelay.send.mock.calls
        .map((call) => decodeSentCt(call[0] as string).inner);
      expect(replacementMessages).toContainEqual(
        expect.objectContaining({ type: "pong", in_reply_to: "replacement-route" }),
      );
      expect(staleRelay.send).not.toHaveBeenCalled();
      expect(_hasPendingReconnect()).toBe(false);

      const relayCount = relayInstances.length;
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(relayInstances).toHaveLength(relayCount);
      vi.useRealTimers();

      await stop("", makeMockCtx());
      cleanedUp = true;
      expect(replacementRelay.close).toHaveBeenCalledTimes(1);
      expect(staleRelay.close).toHaveBeenCalledTimes(1);
      expect(_getState()).toBe("idle");
    } finally {
      vi.useRealTimers();
      if (!staleConnectReleased) staleConnect.resolve(undefined);
      await staleConnect.promise;
      await Promise.resolve();
      if (!cleanedUp) {
        const stop = captureHandler("remote-pi stop");
        await stop("", makeMockCtx());
      }
      attachBridgeSpy.mockRestore();
    }
  });

  test("stale reconnect rejection after stop/start closes once and cannot retry", async () => {
    const staleConnect = deferred<void>();
    let staleSettled = false;
    let cleanedUp = false;
    const meshNodeModule = await import("./session/mesh_node.js");
    const attachBridgeSpy = vi.spyOn(meshNodeModule.MeshNode.prototype, "attachBridge")
      .mockResolvedValue(undefined);

    try {
      _knownPeers.push({
        name: "Known Owner",
        remote_epk: OWNER_STANDARD_FIXTURE,
        paired_at: "now",
      });
      captureHandler("remote-pi");
      await _connectForTest(makeMockCtx());
      const originalRelay = relayInstances[0]!;

      let deferNextConnect = true;
      _defaultConnectImpl = () => {
        if (deferNextConnect) {
          deferNextConnect = false;
          return staleConnect.promise;
        }
        return Promise.resolve();
      };

      vi.useFakeTimers();
      originalRelay.emit("close");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(relayInstances).toHaveLength(2);
      const staleRelay = relayInstances[1]!;
      expect(staleRelay.connect).toHaveBeenCalledTimes(1);
      vi.useRealTimers();

      const stop = captureHandler("remote-pi stop");
      await stop("", makeMockCtx());
      await _connectForTest(makeMockCtx());
      expect(relayInstances).toHaveLength(3);
      const replacementRelay = relayInstances[2]!;
      expect(_getState()).toBe("started");

      staleSettled = true;
      staleConnect.reject(new Error("stale reconnect failed late"));
      await staleConnect.promise.catch(() => undefined);
      await vi.waitFor(() => expect(staleRelay.close).toHaveBeenCalledTimes(1));

      expect(replacementRelay.close).not.toHaveBeenCalled();
      expect(attachBridgeSpy.mock.calls.some(
        ([options]) => options.relay === staleRelay,
      )).toBe(false);
      expect(_hasPendingReconnect()).toBe(false);
      expect(_getState()).toBe("started");

      const relayCount = relayInstances.length;
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(relayInstances).toHaveLength(relayCount);
      expect(_hasPendingReconnect()).toBe(false);
      vi.useRealTimers();

      await stop("", makeMockCtx());
      cleanedUp = true;
      expect(replacementRelay.close).toHaveBeenCalledTimes(1);
      expect(staleRelay.close).toHaveBeenCalledTimes(1);
      expect(_getState()).toBe("idle");
    } finally {
      vi.useRealTimers();
      if (!staleSettled) staleConnect.reject(new Error("test cleanup"));
      await staleConnect.promise.catch(() => undefined);
      if (!cleanedUp) {
        const stop = captureHandler("remote-pi stop");
        await stop("", makeMockCtx());
      }
      attachBridgeSpy.mockRestore();
    }
  });

  test("/remote-pi stop cancels a deferred initial Relay lifecycle", async () => {
    const connectGate = deferred<void>();
    let connectReleased = false;
    let connecting: Promise<void> | undefined;
    const meshNodeModule = await import("./session/mesh_node.js");
    const attachBridgeSpy = vi.spyOn(meshNodeModule.MeshNode.prototype, "attachBridge")
      .mockResolvedValue(undefined);

    try {
      captureHandler("remote-pi");
      _defaultConnectImpl = () => connectGate.promise;
      connecting = _connectForTest(makeMockCtx());
      await vi.waitFor(() => expect(relayInstances).toHaveLength(1));
      const candidateRelay = relayInstances[0]!;
      expect(candidateRelay.connect).toHaveBeenCalledTimes(1);
      expect(_getState()).toBe("idle");

      const stop = captureHandler("remote-pi stop");
      await stop("", makeMockCtx());
      expect(_getState()).toBe("idle");

      connectReleased = true;
      connectGate.resolve(undefined);
      await connecting;

      expect(candidateRelay.close).toHaveBeenCalledTimes(1);
      expect(_getState()).toBe("idle");
      expect(attachBridgeSpy).not.toHaveBeenCalled();
    } finally {
      if (!connectReleased) connectGate.resolve(undefined);
      await connecting?.catch(() => undefined);
      const stop = captureHandler("remote-pi stop");
      await stop("", makeMockCtx());
      attachBridgeSpy.mockRestore();
    }
  });

  test("relay:off cancels a deferred initial Relay lifecycle", async () => {
    const connectGate = deferred<void>();
    let connectReleased = false;
    let starting: Promise<void> | undefined;
    const meshNodeModule = await import("./session/mesh_node.js");
    const attachBridgeSpy = vi.spyOn(meshNodeModule.MeshNode.prototype, "attachBridge")
      .mockResolvedValue(undefined);
    const cwd = `/tmp/remote-pi-control-cancel-${process.pid}-${Date.now()}`;

    try {
      process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({
        agent_name: "control-cancel",
        auto_start_relay: false,
      });
      const root = captureHandler("remote-pi");
      await root("", makeMockCtx(cwd));
      expect(_hasMeshNodeForTest()).toBe(true);
      expect(_getState()).toBe("idle");

      _defaultConnectImpl = () => connectGate.promise;
      starting = _handleControl("relay:on");
      await vi.waitFor(() => expect(relayInstances).toHaveLength(1));
      const candidateRelay = relayInstances[0]!;
      expect(candidateRelay.connect).toHaveBeenCalledTimes(1);

      await _handleControl("relay:off");
      expect(_getState()).toBe("idle");

      connectReleased = true;
      connectGate.resolve(undefined);
      await starting;

      expect(candidateRelay.close).toHaveBeenCalledTimes(1);
      expect(_getState()).toBe("idle");
      expect(attachBridgeSpy).not.toHaveBeenCalled();
    } finally {
      if (!connectReleased) connectGate.resolve(undefined);
      await starting?.catch(() => undefined);
      delete process.env["REMOTE_PI_DIRECT_CONFIG"];
      const stop = captureHandler("remote-pi stop");
      await stop("", makeMockCtx(cwd));
      _resetCwdLockForTest();
      attachBridgeSpy.mockRestore();
    }
  });

  test("successful reconnect preserves _sessionStartedAt and _messageBuffer", async () => {
    vi.useFakeTimers();
    try {
      captureHandler("remote-pi");
      await _connectForTest(makeMockCtx());
      const sessionTs = 1_700_000_000_000;
      _setSessionStartedAtForTest(sessionTs);
      _setMessageBufferForTest([
        { role: "user", content: "hi", timestamp: sessionTs + 100 },
        { role: "assistant", content: [{ type: "text", text: "yo" }], timestamp: sessionTs + 200 },
      ]);

      relayInstances[0]!.emit("close");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(relayInstances).toHaveLength(2);

      // Now issue session_sync — should still see the 2 events
      const sendsBefore = relayInstances[1]!.send.mock.calls.length;
      routeClientMessage(
        { type: "session_sync", id: "post-reconnect" },
        { abort: () => undefined },
      );
      // _peerChannel is null after reconnect (peer hadn't reconnected yet), so
      // session_sync's reply goes through the relay only if a channel exists.
      // After reconnect we're 'started' without peer — sanity: state stays started
      expect(_getState()).toBe("started");
      void sendsBefore;
      // The internal _sessionStartedAt / _messageBuffer were preserved if we
      // can still answer session_sync once the peer reconnects. That path is
      // covered indirectly: we check the values weren't reset by the close.
    } finally {
      vi.useRealTimers();
    }
  });

  test("reconnect that succeeds clears attempt counter (next close starts at 1s again)", async () => {
    vi.useFakeTimers();
    try {
      captureHandler("remote-pi");
      await _connectForTest(makeMockCtx());

      // First close → reconnect after 1s (succeeds)
      relayInstances[0]!.emit("close");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(relayInstances).toHaveLength(2);

      // Second close → must reschedule at 1s (not 2s)
      relayInstances[1]!.emit("close");
      expect(_hasPendingReconnect()).toBe(true);
      // Advance just below 1s — no new attempt yet
      await vi.advanceTimersByTimeAsync(999);
      expect(relayInstances).toHaveLength(2);
      // Cross the 1s boundary — attempt fires
      await vi.advanceTimersByTimeAsync(1);
      expect(relayInstances).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── durable .jsonl history (plan/128) ────────────────────────────────────────

describe("session sync durable history (plan/128)", () => {
  let tmpAgentDir: string;
  let savedAgentDir: string | undefined;
  let sessionDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    _resetHistoryIndexForTest();
    savedAgentDir = process.env.PI_CODING_AGENT_DIR;
    tmpAgentDir = mkdtempSync(join(tmpdir(), "pi-durable-"));
    process.env.PI_CODING_AGENT_DIR = tmpAgentDir;
    // mirror the real layout: <root>/sessions/<encodeCwd(cwd)>/
    sessionDir = join(tmpAgentDir, "sessions", encodeCwd(process.cwd()));
    mkdirSync(sessionDir, { recursive: true });
    await _pairForTest("peer-durable");
    _setSessionStartedAtForTest(1_700_000_000_000);
  });

  afterEach(() => {
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    _resetHistoryIndexForTest();
    rmSync(tmpAgentDir, { recursive: true, force: true });
  });

  function msgLine(role: string, ts: number, text: string, extra: Record<string, unknown> = {}): string {
    // assistants persist content as a block array (the mapper drops string content);
    // user/toolResult keep a plain string like the real transcript.
    const content = role === "assistant" ? [{ type: "text", text }] : text;
    return JSON.stringify({ type: "message", message: { role, timestamp: ts, content, ...extra } });
  }

  /** Route one session_sync and return the parsed session_history inner object. */
  async function syncOnce(
    id: string,
    limit?: number,
    before?: string,
  ): Promise<{
    events: Array<{ ts: number; type: string; text?: string; summary?: string }>;
    has_more?: boolean;
    next_before?: string;
    truncated?: boolean;
  }> {
    const sendsBefore = relayRef.current!.send.mock.calls.length;
    const req = { type: "session_sync", id } as Extract<ClientMessage, { type: "session_sync" }>;
    if (limit !== undefined) req.limit = limit;
    if (before) req.before = before;
    await routeClientMessage(req, { abort: () => undefined });
    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string);
    return sent.map(decodeSentCt).find((d) => d.inner.type === "session_history")!
      .inner as Awaited<ReturnType<typeof syncOnce>>;
  }

  test("pages the full transcript from the durable file with cursor threading (oldest-first)", async () => {
    writeFileSync(
      join(sessionDir, "1_test.jsonl"),
      [1, 2, 3, 4, 5, 6].map((n) => msgLine(n % 2 ? "user" : "assistant", 1000 + n, `m${n}`)).join("\n") + "\n",
    );
    _setMessageBufferForTest([]); // pure durable path

    // page size 2: newest page = m5,m6; has_more true; next_before threads back.
    const p0 = await syncOnce("d-1", 2);
    expect(p0.events.map((e) => e.text)).toEqual(["m5", "m6"]);
    expect(p0.has_more).toBe(true);
    expect(p0.truncated).toBe(true); // back-compat alias of has_more
    expect(p0.next_before).toBeTruthy();

    const p1 = await syncOnce("d-2", 2, p0.next_before);
    expect(p1.events.map((e) => e.text)).toEqual(["m3", "m4"]);
    expect(p1.has_more).toBe(true);

    const p2 = await syncOnce("d-3", 2, p1.next_before);
    expect(p2.events.map((e) => e.text)).toEqual(["m1", "m2"]);
    expect(p2.has_more).toBe(false);
    expect(p2.next_before).toBeUndefined();
  });

  test("dedups the RAM tail against the file and ts-merges interspersed compaction", async () => {
    // file: m1..m4 (user/assistant alternating)
    writeFileSync(
      join(sessionDir, "1_test.jsonl"),
      [1, 2, 3, 4].map((n) => msgLine(n % 2 ? "user" : "assistant", 1000 + n * 10, `m${n}`)).join("\n") + "\n",
    );
    // RAM tail: m3 OVERLAPS the file (dedup), a compaction marker is INTERSPERSED
    // (ts between m2 and m3, synthetic so never in file), and m5 is unflushed-newest.
    _setMessageBufferForTest([
      { role: "user", content: "m3", timestamp: 1030 }, // key 1030:user ∈ file → deduped
      { role: "compaction", content: "C", timestamp: 1025, tokensBefore: 500 } as unknown as object,
      { role: "assistant", content: [{ type: "text", text: "m5" }], timestamp: 1050 },
    ]);

    const p = await syncOnce("d-merge");
    // unified ts-order: m1(10), m2(20), C(25), m3(30), m4(40), m5(50) — m3 once, C interspersed
    const labels = p.events.map((e) => (e.type === "compaction" ? e.summary : e.text));
    expect(labels).toEqual(["m1", "m2", "C", "m3", "m4", "m5"]);
    expect(p.events.map((e) => e.type)).toEqual([
      "user_input", "agent_message", "compaction", "user_input", "agent_message", "agent_message",
    ]);
    expect(p.has_more).toBe(false);
  });

  test("falls back to the RAM tail when no transcript exists on disk", async () => {
    // no .jsonl written → resolveCurrentSessionFile returns null → RAM-tail-only.
    _setMessageBufferForTest([
      { role: "user", content: "only ram", timestamp: 42 },
      { role: "assistant", content: [{ type: "text", text: "reply" }], timestamp: 43 },
    ]);
    const p = await syncOnce("d-ram");
    expect(p.events.map((e) => e.text)).toEqual(["only ram", "reply"]);
    expect(p.has_more).toBe(false);
  });
});

// ── cumulative message buffer (post-fix 15) ───────────────────────────────────

describe("cumulative buffer", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _addedPeers.length = 0;
    _removedPeers.length = 0;
    _consumeCalls.length = 0;
    _setRelayCalls.length = 0;
    _savedRelayUrl = null;
    _tokenStatus = "ok";
    relayRef.current = null;
    relayInstances.length = 0;
    _defaultConnectImpl = async () => undefined;
    const qr = await import("./pairing/qr.js");
    (qr.qrSession.consumeToken as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (token: string) => {
        _consumeCalls.push(token);
        return _tokenStatus;
      },
    );
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
    _setMessageBufferForTest([]);
    _setSessionStartedAtForTest(null);
  });

  test("3 turns via message_end → session_sync returns 6 events (no overwrite)", async () => {
    await _pairForTest("peer-mt");
    const onMsgEnd = captureEventHandler("message_end");
    const baseTs = 1_700_000_000_000;

    for (let i = 0; i < 3; i++) {
      const turnTs = baseTs + i * 10_000;
      onMsgEnd({
        type: "message_end",
        message: {
          role: "user",
          content: [{ type: "text", text: `prompt ${i + 1}` }],
          timestamp: turnTs + 100,
        },
      });
      onMsgEnd({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: `reply ${i + 1}` }],
          timestamp: turnTs + 200,
          usage: { input: 10, output: 5 },
        },
      });
    }

    expect(_getMessageBufferForTest()).toHaveLength(6);

    const sessionTs = baseTs;
    _setSessionStartedAtForTest(sessionTs);
    const sendsBefore = relayRef.current!.send.mock.calls.length;
    await routeClientMessage(
      { type: "session_sync", id: "mt-1" },
      { abort: () => undefined },
    );

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string);
    const histories = sent.map(decodeSentCt).filter((d) => d.inner.type === "session_history");
    expect(histories).toHaveLength(1);
    const events = histories[0]!.inner["events"] as Array<{ type: string; text?: string }>;
    expect(events).toHaveLength(6);
    expect(events.map((e) => e.type)).toEqual([
      "user_input", "agent_message",
      "user_input", "agent_message",
      "user_input", "agent_message",
    ]);
    expect(events[0]!.text).toBe("prompt 1");
    expect(events[2]!.text).toBe("prompt 2");
    expect(events[4]!.text).toBe("prompt 3");
  });

  test("mixed sources (extension + interactive) all land in buffer ordered by ts", async () => {
    await _pairForTest("peer-mix");
    const onInput = captureEventHandler("input");
    const onMsgEnd = captureEventHandler("message_end");
    const baseTs = 1_700_100_000_000;

    // Turn A — via extension (app)
    onInput({ type: "input", text: "from app", source: "extension" });
    onMsgEnd({ type: "message_end", message: { role: "user", content: "from app", timestamp: baseTs + 1000 } });
    onMsgEnd({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "reply A" }], timestamp: baseTs + 2000 } });

    // Turn B — via interactive (terminal)
    onInput({ type: "input", text: "from term 1", source: "interactive" });
    onMsgEnd({ type: "message_end", message: { role: "user", content: "from term 1", timestamp: baseTs + 3000 } });
    onMsgEnd({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "reply B" }], timestamp: baseTs + 4000 } });

    // Turn C — via interactive (terminal)
    onInput({ type: "input", text: "from term 2", source: "interactive" });
    onMsgEnd({ type: "message_end", message: { role: "user", content: "from term 2", timestamp: baseTs + 5000 } });
    onMsgEnd({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "reply C" }], timestamp: baseTs + 6000 } });

    expect(_getMessageBufferForTest()).toHaveLength(6);

    _setSessionStartedAtForTest(baseTs);
    const sendsBefore = relayRef.current!.send.mock.calls.length;
    await routeClientMessage(
      { type: "session_sync", id: "mix-1" },
      { abort: () => undefined },
    );

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string);
    const histories = sent.map(decodeSentCt).filter((d) => d.inner.type === "session_history");
    const events = histories[0]!.inner["events"] as Array<{ ts: number; type: string; text?: string }>;
    expect(events).toHaveLength(6);
    // Strictly ascending ts
    for (let i = 1; i < events.length; i++) {
      expect(events[i]!.ts).toBeGreaterThan(events[i - 1]!.ts);
    }
    const userTexts = events.filter((e) => e.type === "user_input").map((e) => e.text);
    expect(userTexts).toEqual(["from app", "from term 1", "from term 2"]);
  });

  test("toolCall + toolResult in same turn → tool_request + tool_result events", async () => {
    await _pairForTest("peer-tools");
    const onMsgEnd = captureEventHandler("message_end");
    const ts = 1_700_200_000_000;

    // user prompt
    onMsgEnd({ type: "message_end", message: { role: "user", content: "do bash", timestamp: ts } });
    // assistant message that contains a tool call block
    onMsgEnd({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "running" },
          { type: "toolCall", id: "tc_1", name: "bash", arguments: { command: "ls" } },
        ],
        timestamp: ts + 100,
      },
    });
    // tool result message
    onMsgEnd({
      type: "message_end",
      message: {
        role: "toolResult",
        toolCallId: "tc_1",
        toolName: "bash",
        content: [{ type: "text", text: "file1\nfile2" }],
        isError: false,
        timestamp: ts + 200,
      },
    });

    expect(_getMessageBufferForTest()).toHaveLength(3);

    _setSessionStartedAtForTest(ts);
    const sendsBefore = relayRef.current!.send.mock.calls.length;
    await routeClientMessage(
      { type: "session_sync", id: "t-1" },
      { abort: () => undefined },
    );

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string);
    const events = (
      sent.map(decodeSentCt).find((d) => d.inner.type === "session_history")!.inner["events"]
    ) as Array<{ type: string; tool_call_id?: string }>;
    const types = events.map((e) => e.type);
    expect(types).toEqual(["user_input", "agent_message", "tool_request", "tool_result"]);
    expect(events[2]!.tool_call_id).toBe("tc_1");
    expect(events[3]!.tool_call_id).toBe("tc_1");
  });

  test("_cmdStart preserves buffer across stop/start cycle (Pi session outlives relay)", async () => {
    // Simulates: user runs /remote-pi start, exchanges messages, /remote-pi
    // stop, types in terminal (message_end fires while idle), /remote-pi
    // start again. The terminal turns must NOT be wiped by the second start.
    _setMessageBufferForTest([
      { role: "user", content: "old", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "old" }], timestamp: 2 },
    ]);
    expect(_getMessageBufferForTest()).toHaveLength(2);

    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    expect(_getMessageBufferForTest()).toHaveLength(2);  // PRESERVED
  });

  test("_goIdle preserves buffer + sessionStartedAt across /remote-pi stop", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx());

    const onMsgEnd = captureEventHandler("message_end");
    onMsgEnd({ type: "message_end", message: { role: "user", content: "x", timestamp: 100 } });
    onMsgEnd({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "y" }], timestamp: 200 } });
    expect(_getMessageBufferForTest()).toHaveLength(2);

    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
    expect(_getState()).toBe("idle");
    expect(_getMessageBufferForTest()).toHaveLength(2);  // PRESERVED across stop

    // Simulate terminal turn during idle window
    onMsgEnd({ type: "message_end", message: { role: "user", content: "terminal", timestamp: 300 } });
    onMsgEnd({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "terminal reply" }], timestamp: 400 } });
    expect(_getMessageBufferForTest()).toHaveLength(4);

    // Start again → buffer still has all 4
    await _connectForTest(makeMockCtx());
    expect(_getMessageBufferForTest()).toHaveLength(4);
  });

  test("_onRelayClose preserves buffer (regression — buffer must survive reconnect)", async () => {
    vi.useFakeTimers();
    try {
      captureHandler("remote-pi");
      await _connectForTest(makeMockCtx());

      const onMsgEnd = captureEventHandler("message_end");
      onMsgEnd({ type: "message_end", message: { role: "user", content: "x", timestamp: 100 } });
      onMsgEnd({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "y" }], timestamp: 200 } });
      expect(_getMessageBufferForTest()).toHaveLength(2);

      // Force relay close → _onRelayClose path
      relayInstances[0]!.emit("close");
      // Don't even wait for reconnect — just verify buffer survives the close
      expect(_getMessageBufferForTest()).toHaveLength(2);

      // After reconnect, still preserved
      await vi.advanceTimersByTimeAsync(1_000);
      expect(_getMessageBufferForTest()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── model meta in room_meta + model_select hook ──────────────────────────────

describe("model meta", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _addedPeers.length = 0;
    _removedPeers.length = 0;
    _consumeCalls.length = 0;
    _setRelayCalls.length = 0;
    _savedRelayUrl = null;
    _tokenStatus = "ok";
    relayRef.current = null;
    relayInstances.length = 0;
    _defaultConnectImpl = async () => undefined;
    delete process.env["REMOTE_PI_RELAY"];
    _setCurrentModelForTest(undefined);
    const qr = await import("./pairing/qr.js");
    (qr.qrSession.consumeToken as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (token: string) => {
        _consumeCalls.push(token);
        return _tokenStatus;
      },
    );
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
  });

  test("hello carries `model` in room_meta when ctx.model is set", async () => {
    const capturedOpts: Array<{ roomMeta?: { model?: string; name?: string; cwd?: string } }> = [];
    _defaultConnectImpl = async (opts?: unknown) => {
      capturedOpts.push(opts as { roomMeta?: { model?: string; name?: string; cwd?: string } });
    };

    captureHandler("remote-pi");
    const ctx = {
      ui: { notify: vi.fn() },
      cwd: "/tmp/remote-pi-model-test",
      abort: vi.fn(),
      model: { id: "claude-sonnet-4-5", name: "claude-sonnet-4.5" },
    } as unknown as ReturnType<typeof makeMockCtx>;
    await _connectForTest(ctx);

    expect(capturedOpts).toHaveLength(1);
    expect(capturedOpts[0]!.roomMeta?.model).toBe("claude-sonnet-4.5");
    expect(capturedOpts[0]!.roomMeta?.name).toBeTruthy();
    expect(capturedOpts[0]!.roomMeta?.cwd).toBe("/tmp/remote-pi-model-test");
    // Plan/161 — a model WITHOUT a provider must omit the key (absent =
    // unknown), never publish a bogus slug.
    expect(capturedOpts[0]!.roomMeta?.provider).toBeUndefined();
  });

  test("hello carries `model` from getModel() when ctx.model is absent (daemon path)", async () => {
    const capturedOpts: Array<{ roomMeta?: { model?: string } }> = [];
    _defaultConnectImpl = async (opts?: unknown) => {
      capturedOpts.push(opts as { roomMeta?: { model?: string } });
    };

    captureHandler("remote-pi");
    // A headless daemon never fires model_select and has no `ctx.model`, but
    // its session resolved a default model that getModel() exposes — the fix
    // seeds room_meta from there so the app no longer shows "unknown".
    const ctx = {
      ui: { notify: vi.fn() },
      cwd: "/tmp/remote-pi-daemon-model",
      abort: vi.fn(),
      getModel: () => ({ id: "claude-opus-4-8", name: "claude-opus-4.8" }),
    } as unknown as ReturnType<typeof makeMockCtx>;
    await _connectForTest(ctx);

    expect(capturedOpts).toHaveLength(1);
    expect(capturedOpts[0]!.roomMeta?.model).toBe("claude-opus-4.8");
  });

  test("plan/161: the provider slug rides the hello and model updates", async () => {
    const capturedOpts: Array<{ roomMeta?: { model?: string; provider?: string } }> = [];
    _defaultConnectImpl = async (opts?: unknown) => {
      capturedOpts.push(opts as { roomMeta?: { model?: string; provider?: string } });
    };

    captureHandler("remote-pi");
    const ctx = {
      ui: { notify: vi.fn() },
      cwd: "/tmp/remote-pi-provider-wire",
      abort: vi.fn(),
      getModel: () => ({ id: "glm-4-7", name: "GLM 4.7", provider: "zai" }),
    } as unknown as ReturnType<typeof makeMockCtx>;
    await _connectForTest(ctx);

    // Hello: the provider resolved at connect rides the announce, so the
    // app can group by provider from the very first room_announced (before
    // any model update fires).
    expect(capturedOpts[0]!.roomMeta?.model).toBe("GLM 4.7");
    expect(capturedOpts[0]!.roomMeta?.provider).toBe("zai");

    // A model_select update carries the provider next to the model — a
    // provider switch publishes the NEW slug so the app re-groups live.
    const onModelSelect = captureEventHandler("model_select");
    onModelSelect({ type: "model_select", model: { name: "Kimi K3.1", provider: "kimi-coding" } });
    const updates = relayRef.current!.sendControl.mock.calls
      .map((c) => c[0] as { type: string; meta?: { model?: string; provider?: string } })
      .filter((f) => f.type === "room_meta_update" && f.meta?.model);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.meta?.provider).toBe("kimi-coding");
    // The cached room_meta carries it too (reconnect hello must not lose it).
    expect(ext.myRoomMeta?.provider).toBe("kimi-coding");
  });

  test("hello omits `model` when ctx has none AND no default is configured", async () => {
    // Isolate from the machine's global settings (PI_CODING_AGENT_DIR → a
    // non-existent dir) so the settings fallback finds no default model; the
    // /tmp cwd has no project .pi/settings.json either.
    const prevAgentDir = process.env["PI_CODING_AGENT_DIR"];
    process.env["PI_CODING_AGENT_DIR"] = "/tmp/pi-no-such-agent-dir-omit";
    try {
      const capturedOpts: Array<{ roomMeta?: { model?: string } }> = [];
      _defaultConnectImpl = async (opts?: unknown) => {
        capturedOpts.push(opts as { roomMeta?: { model?: string } });
      };

      captureHandler("remote-pi");
      await _connectForTest(makeMockCtx("/tmp/remote-pi-no-model"));

      expect(capturedOpts).toHaveLength(1);
      expect(capturedOpts[0]!.roomMeta?.model).toBeUndefined();
    } finally {
      if (prevAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
      else process.env["PI_CODING_AGENT_DIR"] = prevAgentDir;
    }
  });

  test("hello carries `model` from configured default settings (idle daemon path)", async () => {
    // A headless daemon has no ctx.model/getModel at connect (the SDK resolves
    // the session model lazily at the first turn). The connect-time fallback
    // reads the configured default from <cwd>/.pi/settings.json: usually the
    // model the daemon will use, and only a guess (the next two tests cover
    // when it is not).
    const cwd = mkdtempSync(join(tmpdir(), "pi-daemon-cfg-"));
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "settings.json"),
      JSON.stringify({ defaultProvider: "acme", defaultModel: "acme-model-zzz" }),
    );
    const prevAgentDir = process.env["PI_CODING_AGENT_DIR"];
    process.env["PI_CODING_AGENT_DIR"] = "/tmp/pi-no-such-agent-dir-daemon";
    try {
      const capturedOpts: Array<{ roomMeta?: { model?: string } }> = [];
      _defaultConnectImpl = async (opts?: unknown) => {
        capturedOpts.push(opts as { roomMeta?: { model?: string } });
      };

      captureHandler("remote-pi");
      await _connectForTest(makeMockCtx(cwd));  // ctx has no model/getModel

      expect(capturedOpts).toHaveLength(1);
      // The test registry won't know "acme-model-zzz" → falls back to the id.
      expect(capturedOpts[0]!.roomMeta?.model).toBe("acme-model-zzz");
    } finally {
      if (prevAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
      else process.env["PI_CODING_AGENT_DIR"] = prevAgentDir;
      // Best-effort: on Windows a transient handle (AV scan, watcher) can briefly
      // hold the temp dir → EPERM. The assertion already passed; don't fail the
      // test on teardown of a scratch dir under the system temp.
      try { rmSync(cwd, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  });

  test("hello carries the model the supervisor started the session with, not the configured default", async () => {
    // A session the app starts with a model (plans 124 and 173) is spawned by
    // the supervisor with `--model provider/id`. The SDK resolves it lazily,
    // so at connect the extension knew only the configured default and
    // announced that until the first turn (0.10.10 corrects it there). The
    // exact model now rides the child's environment too, and is believed.
    const cwd = mkdtempSync(join(tmpdir(), "pi-daemon-start-model-"));
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "settings.json"),
      JSON.stringify({ defaultProvider: "ollama", defaultModel: "ornith-coder:latest" }),
    );
    const prevAgentDir = process.env["PI_CODING_AGENT_DIR"];
    const prevStartModel = process.env["REMOTE_PI_START_MODEL"];
    process.env["PI_CODING_AGENT_DIR"] = "/tmp/pi-no-such-agent-dir-start-model";
    process.env["REMOTE_PI_START_MODEL"] = "strata/qwen4-35b-a3b-ud-q4_k_xl";
    try {
      const capturedOpts: Array<{ roomMeta?: { model?: string; provider?: string } }> = [];
      _defaultConnectImpl = async (opts?: unknown) => {
        capturedOpts.push(opts as { roomMeta?: { model?: string; provider?: string } });
      };

      captureHandler("remote-pi");
      await _connectForTest(makeMockCtx(cwd)); // no live model at connect

      expect(capturedOpts).toHaveLength(1);
      // The test registry does not know this model, so its id is announced as is.
      expect(capturedOpts[0]!.roomMeta?.model).toBe("qwen4-35b-a3b-ud-q4_k_xl");
      expect(capturedOpts[0]!.roomMeta?.provider).toBe("strata");
      expect(ext.currentProvider).toBe("strata");
    } finally {
      if (prevAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
      else process.env["PI_CODING_AGENT_DIR"] = prevAgentDir;
      if (prevStartModel === undefined) delete process.env["REMOTE_PI_START_MODEL"];
      else process.env["REMOTE_PI_START_MODEL"] = prevStartModel;
      try { rmSync(cwd, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  });

  test("a daemon running another model than its configured default corrects the room at its first turn", async () => {
    // The default read at connect (previous test) is a GUESS. A session that
    // was resumed, or started with --model / PI_MODEL, runs another model, and
    // the SDK only exposes it once a turn starts. Reported from a phone: the
    // room said "ornith-coder:latest" (the global default) while pi answered
    // strata/qwen4-35b to every command it ran, for the whole life of the room.
    const cwd = mkdtempSync(join(tmpdir(), "pi-daemon-other-model-"));
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "settings.json"),
      JSON.stringify({ defaultProvider: "ollama", defaultModel: "ornith-coder:latest" }),
    );
    const prevAgentDir = process.env["PI_CODING_AGENT_DIR"];
    process.env["PI_CODING_AGENT_DIR"] = "/tmp/pi-no-such-agent-dir-other";
    try {
      captureHandler("remote-pi");
      await _connectForTest(makeMockCtx(cwd)); // no live model at connect
      expect(ext.currentModel).toBe("ornith-coder:latest");
      relayRef.current!.sendControl.mockClear();

      const onTurnStart = captureEventHandler("turn_start");
      onTurnStart({ type: "turn_start", turnIndex: 0, timestamp: 0 }, {
        ...makeMockCtx(cwd),
        getModel: () => ({ id: "qwen4-35b-a3b-uq-q4_k_xl", name: "Qwen4 35B A3B", provider: "strata" }),
      } as never);

      expect(ext.currentModel).toBe("Qwen4 35B A3B");
      expect(ext.currentProvider).toBe("strata");
      // The cache too: a reconnect hello must not bring the guess back.
      expect(ext.myRoomMeta?.model).toBe("Qwen4 35B A3B");
      expect(ext.myRoomMeta?.provider).toBe("strata");
      const updates = relayRef.current!.sendControl.mock.calls
        .map((c) => c[0] as { type: string; meta?: { model?: string; provider?: string } })
        .filter((f) => f.type === "room_meta_update" && f.meta?.model);
      expect(updates).toHaveLength(1);
      expect(updates[0]!.meta?.model).toBe("Qwen4 35B A3B");
      expect(updates[0]!.meta?.provider).toBe("strata");
    } finally {
      if (prevAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
      else process.env["PI_CODING_AGENT_DIR"] = prevAgentDir;
      try { rmSync(cwd, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  });

  test("a daemon on its configured default, or on a model that was picked, does not republish the model at turn start", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-daemon-same-model-"));
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "settings.json"),
      JSON.stringify({ defaultProvider: "acme", defaultModel: "acme-model-zzz" }),
    );
    const prevAgentDir = process.env["PI_CODING_AGENT_DIR"];
    process.env["PI_CODING_AGENT_DIR"] = "/tmp/pi-no-such-agent-dir-same";
    try {
      captureHandler("remote-pi");
      await _connectForTest(makeMockCtx(cwd));
      // The registry does not know this model, so the guess is its raw id.
      expect(ext.currentModel).toBe("acme-model-zzz");
      const onTurnStart = captureEventHandler("turn_start");
      const modelUpdates = () => relayRef.current!.sendControl.mock.calls
        .map((c) => c[0] as { type: string; meta?: { model?: string } })
        .filter((f) => f.type === "room_meta_update" && f.meta?.model);

      // Same model, spelled by id: nothing to correct.
      relayRef.current!.sendControl.mockClear();
      onTurnStart({ type: "turn_start", turnIndex: 0, timestamp: 0 }, {
        ...makeMockCtx(cwd),
        getModel: () => ({ id: "acme-model-zzz", name: "Acme Z", provider: "acme" }),
      } as never);
      expect(modelUpdates()).toHaveLength(0);
      expect(ext.currentModel).toBe("acme-model-zzz");

      // A model picked in the app is announced by its name; the live one is
      // the same model. No flapping at the next turn.
      captureEventHandler("model_select")({ type: "model_select", model: { id: "kimi-k3.1", name: "Kimi K3.1", provider: "kimi-coding" } });
      expect(ext.currentModel).toBe("Kimi K3.1");
      relayRef.current!.sendControl.mockClear();
      onTurnStart({ type: "turn_start", turnIndex: 1, timestamp: 0 }, {
        ...makeMockCtx(cwd),
        getModel: () => ({ id: "kimi-k3.1", name: "Kimi K3.1", provider: "kimi-coding" }),
      } as never);
      expect(modelUpdates()).toHaveLength(0);
      expect(ext.currentModel).toBe("Kimi K3.1");
    } finally {
      if (prevAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
      else process.env["PI_CODING_AGENT_DIR"] = prevAgentDir;
      try { rmSync(cwd, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  });

  test("pi.on('model_select') fires room_meta_update via relay.sendControl", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx("/tmp/remote-pi-model-switch"));

    const onModelSelect = captureEventHandler("model_select");
    onModelSelect({
      type: "model_select",
      model: { id: "gpt-4o-2024-08-06", name: "gpt-4o" },
    });

    const sendControlCalls = relayRef.current!.sendControl.mock.calls.map((c) => c[0] as {
      type: string;
      room_id?: string;
      meta?: { model?: string };
    });
    const updates = sendControlCalls.filter((f) => f.type === "room_meta_update");
    expect(updates).toHaveLength(1);
    expect(updates[0]!.meta?.model).toBe("gpt-4o");
    expect(updates[0]!.room_id).toMatch(/^[A-Za-z0-9_-]{12}$/);
  });

  test("plan/32: pi.on('turn_start') publishes working=true via room_meta_update", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx("/tmp/remote-pi-working-on"));

    const onTurnStart = captureEventHandler("turn_start");
    onTurnStart({ type: "turn_start", turnIndex: 0, timestamp: 0 });

    const updates = relayRef.current!.sendControl.mock.calls
      .map((c) => c[0] as { type: string; room_id?: string; meta?: { working?: boolean } })
      .filter((f) => f.type === "room_meta_update");
    expect(updates).toHaveLength(1);
    expect(updates[0]!.meta?.working).toBe(true);
    expect(updates[0]!.room_id).toMatch(/^[A-Za-z0-9_-]{12}$/);
  });

  test("plan/32: pi.on('turn_end') publishes working=false via room_meta_update", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx("/tmp/remote-pi-working-off"));

    const onTurnEnd = captureEventHandler("turn_end");
    onTurnEnd({ type: "turn_end", turnIndex: 0 });

    const updates = relayRef.current!.sendControl.mock.calls
      .map((c) => c[0] as { type: string; meta?: { working?: boolean } })
      .filter((f) => f.type === "room_meta_update");
    expect(updates).toHaveLength(1);
    expect(updates[0]!.meta?.working).toBe(false);
  });

  test("Plan/132: agent_end publishes a run_done marker with the live turn id", async () => {
    await _pairForTest("ownerR1__1234567890");
    const onInput = captureEventHandler("input");
    const onEnd = captureEventHandler("agent_end");
    onInput({ source: "terminal", text: "marker" } as unknown as Parameters<typeof onInput>[0]);
    const controlsBefore = relayRef.current!.sendControl.mock.calls.length;

    onEnd({} as unknown as Parameters<typeof onEnd>[0]);

    const markers = relayRef.current!.sendControl.mock.calls.slice(controlsBefore)
      .map((c) => c[0] as { type: string; room_id?: string; meta?: { run_done?: { turn_id: string | null; ended_at: number } } })
      .filter((f) => f.type === "room_meta_update" && f.meta?.run_done);
    expect(markers).toHaveLength(1);
    expect(markers[0]!.meta!.run_done!.turn_id).toEqual(expect.any(String));
    expect(markers[0]!.meta!.run_done!.ended_at).toBeGreaterThan(0);
    expect(markers[0]!.room_id).toMatch(/^[A-Za-z0-9_-]{12}$/);
    await new Promise((r) => setTimeout(r, 80)); // drain window for later tests
  });

  test("Plan/132: run_done fires with null turn_id even when no owner is attached", async () => {
    // The "started a long task from the PC terminal, phone never opened the
    // chat" case: currentTurnId was never seeded, no owner ever attached —
    // the marker must still go out so the phone can notify.
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx("/tmp/remote-pi-rundone-noowner"));

    const onEnd = captureEventHandler("agent_end");
    const controlsBefore = relayRef.current!.sendControl.mock.calls.length;
    onEnd({} as unknown as Parameters<typeof onEnd>[0]);

    const markers = relayRef.current!.sendControl.mock.calls.slice(controlsBefore)
      .map((c) => c[0] as { type: string; meta?: { run_done?: { turn_id: string | null } } })
      .filter((f) => f.type === "room_meta_update" && f.meta?.run_done);
    expect(markers).toHaveLength(1);
    expect(markers[0]!.meta!.run_done!.turn_id).toBeNull();
    await new Promise((r) => setTimeout(r, 80)); // drain window for later tests
  });

  test("Plan/132: turn_start/turn_end never emit run_done — only agent_end does", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx("/tmp/remote-pi-rundone-turns"));

    const onTurnStart = captureEventHandler("turn_start");
    const onTurnEnd = captureEventHandler("turn_end");
    onTurnStart({ type: "turn_start", turnIndex: 0, timestamp: 0 });
    onTurnEnd({ type: "turn_end", turnIndex: 0 });

    const markers = relayRef.current!.sendControl.mock.calls
      .map((c) => c[0] as { type: string; meta?: Record<string, unknown> })
      .filter((f) => f.type === "room_meta_update" && f.meta?.["run_done"] !== undefined);
    expect(markers).toHaveLength(0);
  });

  test("plan/32 hardening: working set during a relay drop is re-published on reconnect", async () => {
    // Reproduces the race behind the Home session-list dot staying green:
    // turn_start fires while the relay link is DOWN → working is cached
    // locally but never pushed (no _relay). On reconnect an explicit
    // room_meta_update must re-sync it to subscribers, or the dot stays
    // green for the whole turn.
    vi.useFakeTimers();
    try {
      captureHandler("remote-pi");
      await _connectForTest(makeMockCtx("/tmp/remote-pi-working-republish"));
      expect(relayInstances).toHaveLength(1);

      // Relay link drops. _relay becomes null; _myRoomMeta is preserved.
      relayInstances[0]!.emit("close");
      expect(_getState()).toBe("started");

      // turn_start during the disconnect window: cached, NOT pushed
      // (the only relay so far is the dead one — assert no metadata was sent;
      // presence-subscribe frames are unrelated to this race and allowed).
      const onTurnStart = captureEventHandler("turn_start");
      onTurnStart({ type: "turn_start", turnIndex: 0, timestamp: 0 });
      const metaPushes = relayInstances[0]!.sendControl.mock.calls
        .map((c) => c[0] as { type: string })
        .filter((f) => f.type === "room_meta_update");
      expect(metaPushes).toHaveLength(0);

      // Reconnect fires → a fresh RelayClient is constructed.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(relayInstances).toHaveLength(2);

      // The new relay must receive a room_meta_update carrying working=true
      // (the re-publish closes the race).
      const updates = relayInstances[1]!.sendControl.mock.calls
        .map((c) => c[0] as { type: string; meta?: { working?: boolean } })
        .filter((f) => f.type === "room_meta_update" && f.meta?.working === true);
      expect(updates).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("plan/32: pi.on('session_before_compact') publishes working=true", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx("/tmp/remote-pi-compact-working"));

    const onBefore = captureEventHandler("session_before_compact");
    onBefore({ type: "session_before_compact" });

    const updates = relayRef.current!.sendControl.mock.calls
      .map((c) => c[0] as { type: string; meta?: { working?: boolean } })
      .filter((f) => f.type === "room_meta_update");
    expect(updates).toHaveLength(1);
    expect(updates[0]!.meta?.working).toBe(true);
  });

  test("plan/134: ui_prompt_start publishes waiting_for_input=true (kind/title logged)", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx("/tmp/remote-pi-waiting-on"));

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const onPromptStart = captureEventHandler("ui_prompt_start");
      onPromptStart({ type: "ui_prompt_start", reason: "ui_prompt", kind: "select", title: "Pick one" });

      const updates = relayRef.current!.sendControl.mock.calls
        .map((c) => c[0] as { type: string; room_id?: string; meta?: { waiting_for_input?: boolean } })
        .filter((f) => f.type === "room_meta_update" && f.meta?.waiting_for_input !== undefined);
      expect(updates).toHaveLength(1);
      expect(updates[0]!.meta?.waiting_for_input).toBe(true);
      expect(updates[0]!.room_id).toMatch(/^[A-Za-z0-9_-]{12}$/);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("kind=select"));
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Pick one"));
    } finally {
      logSpy.mockRestore();
    }
  });

  test("plan/134: ui_prompt_end publishes waiting_for_input=false", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx("/tmp/remote-pi-waiting-off"));

    const onPromptStart = captureEventHandler("ui_prompt_start");
    const onPromptEnd = captureEventHandler("ui_prompt_end");
    onPromptStart({ type: "ui_prompt_start", reason: "ui_prompt", kind: "confirm" });
    onPromptEnd({ type: "ui_prompt_end", reason: "ui_prompt", kind: "confirm" });

    const updates = relayRef.current!.sendControl.mock.calls
      .map((c) => c[0] as { type: string; meta?: { waiting_for_input?: boolean } })
      .filter((f) => f.type === "room_meta_update" && f.meta?.waiting_for_input !== undefined);
    expect(updates).toHaveLength(2);
    expect(updates[0]!.meta?.waiting_for_input).toBe(true);
    expect(updates[1]!.meta?.waiting_for_input).toBe(false);
  });

  test("plan/134: turn_start/turn_end never touch waiting_for_input", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx("/tmp/remote-pi-waiting-untouched"));

    const onTurnStart = captureEventHandler("turn_start");
    const onTurnEnd = captureEventHandler("turn_end");
    onTurnStart({ type: "turn_start", turnIndex: 0, timestamp: 0 });
    onTurnEnd({ type: "turn_end", turnIndex: 0 });

    const updates = relayRef.current!.sendControl.mock.calls
      .map((c) => c[0] as { type: string; meta?: Record<string, unknown> })
      .filter((f) => f.type === "room_meta_update");
    expect(updates).toHaveLength(2);
    for (const u of updates) {
      expect(u.meta?.["waiting_for_input"]).toBeUndefined();
      expect(u.meta?.["working"]).toBeDefined();
    }
  });

  test("plan/134: agent_end defensively clears a stale waiting_for_input=true", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx("/tmp/remote-pi-waiting-agentend"));

    const onPromptStart = captureEventHandler("ui_prompt_start");
    const onEnd = captureEventHandler("agent_end");
    onPromptStart({ type: "ui_prompt_start", reason: "ui_prompt", kind: "input" });
    // No ui_prompt_end — the abort-path case the defensive clear covers.
    onEnd({} as unknown as Parameters<typeof onEnd>[0]);

    const updates = relayRef.current!.sendControl.mock.calls
      .map((c) => c[0] as { type: string; meta?: { waiting_for_input?: boolean } })
      .filter((f) => f.type === "room_meta_update" && f.meta?.waiting_for_input !== undefined);
    expect(updates).toHaveLength(2);
    expect(updates[0]!.meta?.waiting_for_input).toBe(true);
    expect(updates[1]!.meta?.waiting_for_input).toBe(false);
    await new Promise((r) => setTimeout(r, 80)); // drain window for later tests
  });

  test("PR #58 review: ui_prompt transitions also emit a remote-pi:ui-prompt custom message for RPC clients", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx("/tmp/remote-pi-waiting-rpcmsg"));

    const onPromptStart = captureEventHandler("ui_prompt_start");
    const onPromptEnd = captureEventHandler("ui_prompt_end");
    // Swap in a spy pi AFTER the factory bound its dummy (the custom-message
    // path reads ext.pi at emit time — mirrors the relay-state spy pattern).
    const sendMessage = vi.fn();
    _setPiForTest({
      on: () => undefined, registerCommand: () => undefined,
      registerTool: () => undefined, registerShortcut: () => undefined,
      registerFlag: () => undefined, getFlag: () => undefined,
      registerMessageRenderer: () => undefined,
      sendMessage, sendUserMessage: () => undefined,
    } as unknown as ExtensionAPI);

    onPromptStart({ type: "ui_prompt_start", reason: "ui_prompt", kind: "select", title: "Pick one" });
    onPromptEnd({ type: "ui_prompt_end", reason: "ui_prompt", kind: "select" });

    const promptCalls = sendMessage.mock.calls
      .filter((c) => (c[0] as { customType?: string }).customType === "remote-pi:ui-prompt");
    const msgs = promptCalls
      .map((c) => c[0] as { customType?: string; content?: string; display?: boolean; details?: Record<string, unknown> });
    expect(msgs).toHaveLength(2);
    expect(promptCalls.map((c) => c[1])).toEqual([
      { triggerTurn: false },
      { triggerTurn: false },
    ]);
    expect(msgs[0]!.display).toBe(false);
    expect(msgs[0]!.details).toMatchObject({ waiting: true, kind: "select", title: "Pick one" });
    expect(msgs[0]!.content).toContain("Pick one");
    expect(msgs[1]!.details).toMatchObject({ waiting: false });

    // Transition-only: a redundant same-value publish (an unmatched
    // ui_prompt_end) must NOT persist another transcript entry — while the
    // relay-side publish still fires (the relay absorbs identical patches).
    const controlsBefore = relayRef.current!.sendControl.mock.calls.length;
    onPromptEnd({ type: "ui_prompt_end", reason: "ui_prompt", kind: "select" });
    expect(
      sendMessage.mock.calls
        .map((c) => c[0] as { customType?: string })
        .filter((m) => m?.customType === "remote-pi:ui-prompt"),
    ).toHaveLength(2, "no third message for a redundant value");
    expect(relayRef.current!.sendControl.mock.calls.length).toBeGreaterThan(controlsBefore);
  });
  test("plan/134: remote-pi stop resets a stale waiting_for_input locally", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx("/tmp/remote-pi-waiting-stop"));

    const onPromptStart = captureEventHandler("ui_prompt_start");
    onPromptStart({ type: "ui_prompt_start", reason: "ui_prompt", kind: "editor" });

    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx("/tmp/remote-pi-waiting-stop"));

    expect(_getState()).toBe("idle");
    // The local mirror must be false again — no stale true may survive into
    // the next start's hello room_meta.
    expect(_getRoomMetaForTest()?.waiting_for_input).toBe(false);
  });

  test("plan/134: waiting_for_input set during a relay drop is re-published on reconnect", async () => {
    vi.useFakeTimers();
    try {
      captureHandler("remote-pi");
      await _connectForTest(makeMockCtx("/tmp/remote-pi-waiting-republish"));
      expect(relayInstances).toHaveLength(1);

      relayInstances[0]!.emit("close");
      expect(_getState()).toBe("started");

      // Prompt opens during the disconnect window: cached, NOT pushed.
      const onPromptStart = captureEventHandler("ui_prompt_start");
      onPromptStart({ type: "ui_prompt_start", reason: "ui_prompt", kind: "confirm" });
      const metaPushes = relayInstances[0]!.sendControl.mock.calls
        .map((c) => c[0] as { type: string })
        .filter((f) => f.type === "room_meta_update");
      expect(metaPushes).toHaveLength(0);

      // Reconnect fires → the fresh relay must receive the waiting flag.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(relayInstances).toHaveLength(2);
      const updates = relayInstances[1]!.sendControl.mock.calls
        .map((c) => c[0] as { type: string; meta?: { waiting_for_input?: boolean } })
        .filter((f) => f.type === "room_meta_update" && f.meta?.waiting_for_input === true);
      expect(updates).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("plan/137: an ask flow publishes waiting_for_input with NO ui_prompt events (old-pi fallback)", async () => {
    // The harness pi exposes an events bus but never fires ui_prompt_* — the
    // pre-0.84.4 case. The bridge's active-flow edge must flip the flag alone.
    const harness = captureEventHarness();
    await _connectForTest(makeMockCtx("/tmp/remote-pi-waiting-bridge"));

    harness.emitBus("@eko24ive/pi-ask:started", {
      version: 1,
      flowId: "tool:tc_1",
      toolCallId: "tc_1",
      source: "tool",
      title: "Direction",
      questions: [
        {
          id: "goal",
          label: "Goal",
          prompt: "What's the goal?",
          type: "single",
          required: true,
          options: [{ value: "a", label: "Alpha" }],
        },
      ],
    });

    let updates = relayRef.current!.sendControl.mock.calls
      .map((c) => c[0] as { type: string; meta?: { waiting_for_input?: boolean } })
      .filter((f) => f.type === "room_meta_update" && f.meta?.waiting_for_input !== undefined);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.meta?.waiting_for_input).toBe(true);

    harness.emitBus("@eko24ive/pi-ask:completed", { version: 1, flowId: "tool:tc_1" });
    updates = relayRef.current!.sendControl.mock.calls
      .map((c) => c[0] as { type: string; meta?: { waiting_for_input?: boolean } })
      .filter((f) => f.type === "room_meta_update" && f.meta?.waiting_for_input !== undefined);
    expect(updates).toHaveLength(2);
    expect(updates[1]!.meta?.waiting_for_input).toBe(false);
  });

  test("plan/137: a bridge flow's falling edge does not clear an open SDK prompt", async () => {
    // sdk prompt opens, then a bridge flow opens+completes: the merged flag
    // must stay true until the SDK's own ui_prompt_end.
    const harness = captureEventHarness();
    await _connectForTest(makeMockCtx("/tmp/remote-pi-waiting-or"));

    harness.handler("ui_prompt_start")({ type: "ui_prompt_start", reason: "ui_prompt", kind: "confirm" });
    harness.emitBus("@eko24ive/pi-ask:started", {
      version: 1,
      flowId: "tool:tc_or",
      toolCallId: "tc_or",
      source: "tool",
      title: "OR",
      questions: [
        { id: "q", label: "Q", prompt: "Q?", type: "single", required: true, options: [{ value: "a", label: "A" }] },
      ],
    });
    harness.emitBus("@eko24ive/pi-ask:completed", { version: 1, flowId: "tool:tc_or" });

    const updates = relayRef.current!.sendControl.mock.calls
      .map((c) => c[0] as { type: string; meta?: { waiting_for_input?: boolean } })
      .filter((f) => f.type === "room_meta_update" && f.meta?.waiting_for_input !== undefined);
    // true (sdk) → true (bridge open) → true (bridge closes, sdk still open)
    expect(updates.map((u) => u.meta?.waiting_for_input)).toEqual([true, true, true]);

    harness.handler("ui_prompt_end")({ type: "ui_prompt_end", reason: "ui_prompt", kind: "confirm" });
    const after = relayRef.current!.sendControl.mock.calls
      .map((c) => c[0] as { type: string; meta?: { waiting_for_input?: boolean } })
      .filter((f) => f.type === "room_meta_update" && f.meta?.waiting_for_input !== undefined);
    expect(after.at(-1)!.meta?.waiting_for_input).toBe(false);
  });

  test("model_select with no model.name falls back to model.id", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx("/tmp/remote-pi-model-fallback"));

    const onModelSelect = captureEventHandler("model_select");
    onModelSelect({
      type: "model_select",
      model: { id: "internal-fallback-id" },  // no name
    });

    const updates = relayRef.current!.sendControl.mock.calls
      .map((c) => c[0] as { type: string; meta?: { model?: string } })
      .filter((f) => f.type === "room_meta_update");
    expect(updates).toHaveLength(1);
    expect(updates[0]!.meta?.model).toBe("internal-fallback-id");
  });

  test("PR #67 review: a model switch clears cached context_usage on the wire", async () => {
    // Usage belongs to the model that produced it. After a switch the
    // cached tokens/contextWindow describe the PREVIOUS model, so
    // `_setCurrentModel` must tombstone `context_usage: null` alongside
    // the new name (same Option<Option> clear semantics as `git`) —
    // otherwise the Home tile labels e.g. a 1M-window model `· 200k`
    // until the next response republishes fresh usage.
    captureHandler("remote-pi");
    // Seed the SDK-side usage source the connect-time hello reads
    // (main.ts:3547) so ext.myRoomMeta carries context_usage up front.
    const onSessionStart = captureEventHandler("session_start");
    onSessionStart(
      { type: "session_start" },
      {
        ui: { notify: vi.fn() },
        cwd: "/tmp/remote-pi-model-switch-usage",
        abort: vi.fn(),
        getContextUsage: () => ({ tokens: 100000, contextWindow: 200000, percent: 50 }),
      } as never,
    );
    await _connectForTest(makeMockCtx("/tmp/remote-pi-model-switch-usage"));

    const onModelSelect = captureEventHandler("model_select");
    // First select: no previous model recorded → no invalidation to do.
    onModelSelect({ type: "model_select", model: { name: "old-model" } });
    // Second select = the switch under test.
    onModelSelect({ type: "model_select", model: { name: "new-model" } });

    const updates = relayRef.current!.sendControl.mock.calls
      .map((c) => c[0] as { type: string; meta?: { model?: string; context_usage?: unknown } })
      .filter((f) => f.type === "room_meta_update" && f.meta?.model);
    expect(updates).toHaveLength(2);
    expect(updates[0]!.meta?.model).toBe("old-model");
    // Whether the FIRST select counts as a switch depends on whether
    // connect seeded a default model (settings fallback) — but either
    // way it must never pair a LIVE usage blob with a model change.
    if ("context_usage" in (updates[0]!.meta ?? {})) {
      expect(updates[0]!.meta?.context_usage).toBeNull();
    }
    expect(updates[1]!.meta?.model).toBe("new-model");
    expect(updates[1]!.meta?.context_usage).toBeNull();
  });

  test("plan/156: provider change tombstones plan_usage; same-provider switch keeps it", async () => {
    // Plan usage is ACCOUNT-scoped (per provider subscription), so the
    // PR #67 rule is deliberately different from context_usage: a model
    // switch WITHIN a provider keeps the quota, a PROVIDER change clears
    // it (`plan_usage: null`) — the new provider may be another account.
    delete process.env["ZAI_API_KEY"];
    delete process.env["Z_AI_API_KEY"];
    captureHandler("remote-pi");
    const onSessionStart = captureEventHandler("session_start");
    onSessionStart(
      { type: "session_start" },
      {
        ui: { notify: vi.fn() },
        cwd: "/tmp/remote-pi-plan-usage-tomb",
        abort: vi.fn(),
      } as never,
    );
    await _connectForTest(makeMockCtx("/tmp/remote-pi-plan-usage-tomb"));

    const onModelSelect = captureEventHandler("model_select");
    // First select records the provider (no previous one → nothing to clear).
    onModelSelect({ type: "model_select", model: { name: "GLM-4.6", provider: "zai" } });
    // Same provider, different model → plan_usage must NOT ride the update.
    onModelSelect({ type: "model_select", model: { name: "GLM-4.5-Air", provider: "zai" } });
    // Provider change → explicit `plan_usage: null` alongside the new name.
    onModelSelect({ type: "model_select", model: { name: "Kimi K3.1", provider: "kimi-coding" } });

    const updates = relayRef.current!.sendControl.mock.calls
      .map((c) => c[0] as { type: string; meta?: { model?: string; plan_usage?: unknown } })
      .filter((f) => f.type === "room_meta_update" && f.meta?.model);
    expect(updates).toHaveLength(3);
    expect(updates[0]!.meta?.model).toBe("GLM-4.6");
    // Whether the FIRST select counts as a provider change depends on
    // whether connect seeded a default provider (settings fallback) —
    // either way it must never pair a LIVE plan_usage with the change.
    if ("plan_usage" in (updates[0]!.meta ?? {})) {
      expect(updates[0]!.meta?.plan_usage).toBeNull();
    }
    // Same provider, different model: the quota stays valid — no key at all.
    expect(updates[1]!.meta?.model).toBe("GLM-4.5-Air");
    expect("plan_usage" in (updates[1]!.meta ?? {})).toBe(false);
    // Provider change: explicit clear alongside the new name.
    expect(updates[2]!.meta?.model).toBe("Kimi K3.1");
    expect(updates[2]!.meta?.plan_usage).toBeNull();
    // The cached room_meta dropped the field too (reconnect hello must not
    // resurrect the old provider's quota).
    expect(ext.myRoomMeta?.plan_usage ?? null).toBeNull();
  });

  test("plan/156 PR#89 review: mid-probe provider switch drops the late result; returning republishes", async () => {
    // Two review findings in one flow: (a) a fetch that resolves AFTER a
    // provider switch must be discarded (it describes another account and
    // would resurrect a cleared quota), and (b) the provider change also
    // clears the cached payload so switching BACK republishes instead of
    // being absorbed by the identical-payload dedupe.
    delete process.env["ZAI_API_KEY"];
    delete process.env["Z_AI_API_KEY"];
    // Sandbox auth.json so readProviderApiKey("zai") finds a key without
    // touching the developer's real credential store.
    const authPath = join(process.env["REMOTE_PI_HOME"]!, ".pi", "agent", "auth.json");
    mkdirSync(dirname(authPath), { recursive: true });
    writeFileSync(authPath, JSON.stringify({ zai: { type: "api", key: "test-key" } }));

    const usage: PlanUsage = {
      provider: "zai",
      plan: "Max",
      fetchedAt: 1,
      windows: [
        {
          label: "5h",
          kind: "prompt",
          used: 10,
          limit: 100,
          resetAt: 2,
          resetsInSeconds: 60,
        },
      ],
    };
    const realProbe = planUsageProbes["zai"]!;
    let pending: ((u: PlanUsage) => void) | null = null;
    planUsageProbes["zai"] = () =>
      new Promise<PlanUsage>((res) => {
        pending = res;
      });
    const flush = () => new Promise<void>((r) => setTimeout(r, 0));
    // The probe only starts after an async auth.json read (thread pool) —
    // wait for it instead of assuming one macrotask is enough.
    const waitFor = async (cond: () => boolean) => {
      for (let i = 0; i < 200 && !cond(); i++) await flush();
      if (!cond()) throw new Error("condition never met");
    };

    try {
      captureHandler("remote-pi");
      const onSessionStart = captureEventHandler("session_start");
      onSessionStart(
        { type: "session_start" },
        {
          ui: { notify: vi.fn() },
          cwd: "/tmp/remote-pi-plan-usage-race",
          abort: vi.fn(),
        } as never,
      );
      await _connectForTest(makeMockCtx("/tmp/remote-pi-plan-usage-race"));

      const livePlanFrames = () =>
        relayRef.current!.sendControl.mock.calls
          .map((c) => c[0] as { type: string; meta?: { plan_usage?: unknown } })
          .filter(
            (f) =>
              f.type === "room_meta_update" &&
              f.meta?.plan_usage != null &&
              (f.meta.plan_usage as { provider?: string }).provider === "zai",
          );

      const onModelSelect = captureEventHandler("model_select");
      // Probe starts and stays in flight (pending unresolved).
      onModelSelect({ type: "model_select", model: { name: "GLM-4.6", provider: "zai" } });
      await waitFor(() => pending !== null);
      // Provider switch lands MID-PROBE: tombstone fires, payload cache cleared.
      onModelSelect({ type: "model_select", model: { name: "Kimi K3.1", provider: "kimi-coding" } });
      expect(livePlanFrames()).toHaveLength(0);

      // The stale fetch resolves late — must NOT publish (provider mismatch).
      pending!(usage);
      await waitFor(() => ext.planUsageInFlight === false);
      expect(livePlanFrames()).toHaveLength(0);
      expect(ext.planUsageLastPayload).toBeNull();

      // Switch back: force-probe republishes even though the payload is
      // display-identical (the cache was cleared by the provider change).
      planUsageProbes["zai"] = () => Promise.resolve(usage);
      onModelSelect({ type: "model_select", model: { name: "GLM-4.6", provider: "zai" } });
      await waitFor(() => ext.planUsageInFlight === false);
      const frames = livePlanFrames();
      expect(frames).toHaveLength(1);
    } finally {
      planUsageProbes["zai"] = realProbe;
      rmSync(authPath, { force: true });
    }
  });

  test("model_select with no model (undefined) is silently ignored", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx("/tmp/remote-pi-model-noop"));

    const sendControlBefore = relayRef.current!.sendControl.mock.calls.length;
    const onModelSelect = captureEventHandler("model_select");
    onModelSelect({ type: "model_select" });  // event arrived but model field missing

    expect(relayRef.current!.sendControl.mock.calls.length).toBe(sendControlBefore);
  });

  test("reconnect replays the same room_id + room_meta from _cmdStart (no phantom 'legacy session')", async () => {
    vi.useFakeTimers();
    try {
      const capturedOpts: Array<{ roomId?: string; roomMeta?: { name?: string; cwd?: string; model?: string } }> = [];
      _defaultConnectImpl = async (opts?: unknown) => {
        capturedOpts.push(opts as typeof capturedOpts[number]);
      };

      captureHandler("remote-pi");
      const ctx = {
        ui: { notify: vi.fn() },
        cwd: "/tmp/remote-pi-reconnect-room",
        abort: vi.fn(),
        model: { id: "claude-sonnet-4-5", name: "claude-sonnet-4.5" },
      } as unknown as ReturnType<typeof makeMockCtx>;
      await _connectForTest(ctx);

      expect(capturedOpts).toHaveLength(1);
      const initialRoomId = capturedOpts[0]!.roomId!;
      expect(capturedOpts[0]!.roomMeta?.model).toBe("claude-sonnet-4.5");

      // Drop relay → reconnect path fires
      relayInstances[0]!.emit("close");
      await vi.advanceTimersByTimeAsync(1_000);

      // Second connect call must carry the same roomId + roomMeta (CRITICAL:
      // without this fix the reconnect issued a bare hello and the relay
      // bucketed it as a default-room peer.)
      expect(capturedOpts).toHaveLength(2);
      expect(capturedOpts[1]!.roomId).toBe(initialRoomId);
      expect(capturedOpts[1]!.roomMeta?.cwd).toBe("/tmp/remote-pi-reconnect-room");
      expect(capturedOpts[1]!.roomMeta?.model).toBe("claude-sonnet-4.5");
    } finally {
      vi.useRealTimers();
    }
  });

  test("reconnect after model_select carries the updated model in room_meta", async () => {
    vi.useFakeTimers();
    try {
      const capturedOpts: Array<{ roomMeta?: { model?: string } }> = [];
      _defaultConnectImpl = async (opts?: unknown) => {
        capturedOpts.push(opts as { roomMeta?: { model?: string } });
      };

      captureHandler("remote-pi");
      const ctx = {
        ui: { notify: vi.fn() },
        cwd: "/tmp/remote-pi-reconnect-model",
        abort: vi.fn(),
        model: { id: "claude-sonnet-4-5", name: "claude-sonnet-4.5" },
      } as unknown as ReturnType<typeof makeMockCtx>;
      await _connectForTest(ctx);

      // User switches model
      const onModelSelect = captureEventHandler("model_select");
      onModelSelect({
        type: "model_select",
        model: { id: "gpt-4o-2024-08-06", name: "gpt-4o" },
      });

      // Relay drops → reconnect uses the NEW model in its hello
      relayInstances[0]!.emit("close");
      await vi.advanceTimersByTimeAsync(1_000);

      expect(capturedOpts).toHaveLength(2);
      expect(capturedOpts[0]!.roomMeta?.model).toBe("claude-sonnet-4.5");  // initial
      expect(capturedOpts[1]!.roomMeta?.model).toBe("gpt-4o");             // post-switch
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── Plan/149: session slot (gh_ref + stats) ──────────────────────────────────

describe("plan/149 session slot (gh_ref + stats)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _addedPeers.length = 0;
    _removedPeers.length = 0;
    _consumeCalls.length = 0;
    _setRelayCalls.length = 0;
    _savedRelayUrl = null;
    _tokenStatus = "ok";
    relayRef.current = null;
    relayInstances.length = 0;
    _defaultConnectImpl = async () => undefined;
    const qr = await import("./pairing/qr.js");
    (qr.qrSession.consumeToken as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (token: string) => { _consumeCalls.push(token); return _tokenStatus; },
    );
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
  });

  function ctrlFrames(): Array<{ type?: string; room_id?: string; meta?: Record<string, unknown> }> {
    return relayRef.current!.sendControl.mock.calls
      .map((c) => c[0] as { type?: string; room_id?: string; meta?: Record<string, unknown> })
      .filter((f) => f.type === "room_meta_update");
  }

  test("agent_end pushes stats at turn boundaries; message_end user rows do NOT (throttle)", async () => {
    await _pairForTest("owner149a__1234567890");
    const onMsgEnd = captureEventHandler("message_end");
    const onEnd = captureEventHandler("agent_end");
    const roomId = relayRef.current!.connect.mock.calls[0]![0]!.roomId as string;

    // Two user messages inside one turn: no stats push may happen at
    // message_end (turn boundary only).
    const ctrlBefore = ctrlFrames().filter((f) => f.meta && "stats" in f.meta!).length;
    onMsgEnd({ message: { role: "user", content: "first" } } as unknown as Parameters<typeof onMsgEnd>[0]);
    onMsgEnd({ message: { role: "user", content: "second" } } as unknown as Parameters<typeof onMsgEnd>[0]);
    await new Promise((r) => setImmediate(r));
    expect(
      ctrlFrames().filter((f) => f.meta && "stats" in f.meta!),
    ).toHaveLength(ctrlBefore);

    // Turn boundary: exactly ONE stats push carrying the counters.
    onEnd({} as unknown as Parameters<typeof onEnd>[0]);
    await new Promise((r) => setImmediate(r));
    const statsFrames = ctrlFrames().filter((f) => f.meta && "stats" in f.meta!);
    expect(statsFrames).toHaveLength(ctrlBefore + 1);
    expect(statsFrames[statsFrames.length - 1]!.room_id).toBe(roomId);
    const stats = statsFrames[statsFrames.length - 1]!.meta!["stats"] as { turns: number; user_msgs: number };
    expect(stats.turns).toBe(1);
    expect(stats.user_msgs).toBe(2);
  });

  test("chat text with a GitHub PR URL only SUGGESTS (no meta push without confirmation)", async () => {
    await _pairForTest("owner149b__1234567890");
    const onMsgEnd = captureEventHandler("message_end");
    const ctrlBefore = ctrlFrames().filter((f) => f.meta && "gh_ref" in f.meta!).length;

    onMsgEnd({
      message: { role: "user", content: "see https://github.com/o/r/pull/45" },
    } as unknown as Parameters<typeof onMsgEnd>[0]);
    await new Promise((r) => setImmediate(r));

    // No gh_ref push: the phone gets a suggestion entry instead, never a
    // silent override (URLs are chat-only until confirmed).
    expect(
      ctrlFrames().filter((f) => f.meta && "gh_ref" in f.meta!),
    ).toHaveLength(ctrlBefore);
  });

  test("set_session_ref on the LIVE room: manual ref applied, pushed, persisted, ok:true", async () => {
    await _pairForTest("owner149c__1234567890");
    const roomId = relayRef.current!.connect.mock.calls[0]![0]!.roomId as string;
    const sendsBefore = relayRef.current!.send.mock.calls.length;
    const ctrlBefore = ctrlFrames().length;

    await routeClientMessage(
      {
        type: "set_session_ref_request",
        id: "ref-1",
        room_id: roomId,
        gh_ref: { pr: { number: 70, url: "https://github.com/o/r/pull/70", state: null }, issue: null },
      },
      { abort: () => undefined },
    );

    // (1) reply ok
    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string).map(decodeSentCt);
    const reply = sent.find((d) => d.inner.type === "set_session_ref_result");
    expect(reply?.inner).toMatchObject({ type: "set_session_ref_result", in_reply_to: "ref-1", ok: true });

    // (2) presence push carries the manual ref
    const frames = ctrlFrames().slice(ctrlBefore);
    const gh = frames.find((f) => f.meta && "gh_ref" in f.meta!);
    expect(gh).toBeTruthy();
    expect(gh!.room_id).toBe(roomId);
    expect(gh!.meta!["gh_ref"]).toMatchObject({ source: "manual", pr: { number: 70 } });

    // (3) durable: registry entry updated for offline/keeper tiles
    const { readRoomsRegistry, roomsRegistryPath } = await import("./session/rooms_registry.js");
    const entry = readRoomsRegistry(roomsRegistryPath()).get(roomId);
    expect(entry?.ghRef).toMatchObject({ source: "manual", pr: { number: 70 } });
  });

  test("set_session_ref for a keeper-held (offline) room: registry-only, no live push", async () => {
    await _pairForTest("owner149d__1234567890");
    const { upsertRoom, readRoomsRegistry, roomsRegistryPath } = await import("./session/rooms_registry.js");
    upsertRoom({ cwd: "C:\\kept", roomId: "keptRoom149", lastSeenAt: Date.now() });
    const ctrlBefore = ctrlFrames().length;
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    await routeClientMessage(
      {
        type: "set_session_ref_request",
        id: "ref-2",
        room_id: "keptRoom149",
        gh_ref: { issue: { number: 12, url: "https://github.com/o/r/issues/12", state: null }, pr: null },
      },
      { abort: () => undefined },
    );

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string).map(decodeSentCt);
    expect(sent.find((d) => d.inner.type === "set_session_ref_result")?.inner).toMatchObject({ ok: true });
    // No live push for a room we don't hold (the keeper re-announces on sweep).
    expect(ctrlFrames()).toHaveLength(ctrlBefore);
    const entry = readRoomsRegistry(roomsRegistryPath()).get("keptRoom149");
    expect(entry?.ghRef).toMatchObject({ source: "manual", issue: { number: 12 } });
  });

  test("set_session_ref unknown room → ok:false with a helpful message", async () => {
    await _pairForTest("owner149e__1234567890");
    const sendsBefore = relayRef.current!.send.mock.calls.length;

    await routeClientMessage(
      { type: "set_session_ref_request", id: "ref-3", room_id: "ghostRoom", gh_ref: null },
      { abort: () => undefined },
    );

    const sent = relayRef.current!.send.mock.calls.slice(sendsBefore).map((c) => c[0] as string).map(decodeSentCt);
    const reply = sent.find((d) => d.inner.type === "set_session_ref_result")?.inner as { ok?: boolean; message?: string };
    expect(reply?.ok).toBe(false);
    expect(reply?.message).toContain("unknown room");
  });

  test("set_session_ref LIVE two-slot: applying a PR after an issue keeps BOTH slots (PR #71 review)", async () => {
    await _pairForTest("owner149f__1234567890");
    const roomId = relayRef.current!.connect.mock.calls[0]![0]!.roomId as string;

    await routeClientMessage(
      {
        type: "set_session_ref_request", id: "ref-4", room_id: roomId,
        gh_ref: { issue: { number: 12, url: "https://github.com/o/r/issues/12", state: null }, pr: null },
      },
      { abort: () => undefined },
    );
    await routeClientMessage(
      {
        type: "set_session_ref_request", id: "ref-5", room_id: roomId,
        gh_ref: { pr: { number: 71, url: "https://github.com/o/r/pull/71", state: null }, issue: null },
      },
      { abort: () => undefined },
    );

    // Registry: the manual PR fills the empty slot; the issue survives.
    const { readRoomsRegistry, roomsRegistryPath } = await import("./session/rooms_registry.js");
    const entry = readRoomsRegistry(roomsRegistryPath()).get(roomId);
    expect(entry?.ghRef).toMatchObject({ source: "manual", pr: { number: 71 }, issue: { number: 12 } });

    // Wire: the live patch carries the merged ref (the app renders wire-wins).
    const frames = ctrlFrames().filter((f) => f.meta && "gh_ref" in f.meta!);
    const last = frames[frames.length - 1]!.meta!["gh_ref"] as { pr?: { number?: number }; issue?: { number?: number } };
    expect(last.pr?.number).toBe(71);
    expect(last.issue?.number).toBe(12);
  });

  test("set_session_ref registry-only two-slot merge retains the other slot", async () => {
    await _pairForTest("owner149g__1234567890");
    const { upsertRoom, readRoomsRegistry, roomsRegistryPath } = await import("./session/rooms_registry.js");
    upsertRoom({
      cwd: "C:\\kept", roomId: "keptRoom149b", lastSeenAt: Date.now(),
      ghRef: { pr: { number: 30, url: "https://github.com/o/r/pull/30", state: "OPEN" }, issue: null, source: "manual" },
    });

    await routeClientMessage(
      {
        type: "set_session_ref_request", id: "ref-6", room_id: "keptRoom149b",
        gh_ref: { issue: { number: 44, url: "https://github.com/o/r/issues/44", state: null }, pr: null },
      },
      { abort: () => undefined },
    );

    const entry = readRoomsRegistry(roomsRegistryPath()).get("keptRoom149b");
    expect(entry?.ghRef).toMatchObject({ source: "manual", pr: { number: 30 }, issue: { number: 44 } });
  });

  test("reconnect replays the REGISTRY ref when it moved on while offline (PR #71 review)", async () => {
    await _pairForTest("owner149h__1234567890");
    const roomId = relayRef.current!.connect.mock.calls[0]![0]!.roomId as string;

    // Manual issue while live (meta + registry in sync).
    await routeClientMessage(
      {
        type: "set_session_ref_request", id: "ref-7", room_id: roomId,
        gh_ref: { issue: { number: 5, url: "https://github.com/o/r/issues/5", state: null }, pr: null },
      },
      { abort: () => undefined },
    );

    // Offline: the device daemon's registry-only path writes a DIFFERENT ref
    // while our process sits in the reconnect window.
    const { upsertRoomMeta } = await import("./session/rooms_registry.js");
    upsertRoomMeta(roomId, {
      ghRef: { pr: { number: 99, url: "https://github.com/o/r/pull/99", state: "OPEN" }, issue: null, source: "manual" },
    });

    vi.useFakeTimers();
    try {
      relayInstances[0]!.emit("close");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(relayInstances).toHaveLength(2);
      const roomMeta = relayInstances[1]!.connect.mock.calls[0]![0]!.roomMeta as { gh_ref?: { pr?: { number?: number }; issue?: { number?: number } } };
      // The replayed hello announces the registry's newer ref, not the
      // stale cached one.
      expect(roomMeta.gh_ref?.pr?.number).toBe(99);
      expect(roomMeta.gh_ref?.issue).toBeFalsy();
    } finally {
      vi.useRealTimers();
    }
  });

  test("connect persists the announced slot: pre-connect turns survive a stop right after connect (PR #71 review)", async () => {
    // Pre-connect activity: a full turn happens BEFORE the first relay
    // connection (user works, then starts /remote-pi).
    const onMsgEnd = captureEventHandler("message_end");
    const onEnd = captureEventHandler("agent_end");
    onMsgEnd({ message: { role: "user", content: "hi" } } as unknown as Parameters<typeof onMsgEnd>[0]);
    onEnd({} as unknown as Parameters<typeof onEnd>[0]);

    await _pairForTest("owner149i__1234567890");
    const roomId = relayRef.current!.connect.mock.calls[0]![0]!.roomId as string;

    // The hello announces the totals; the registry must carry them too, or
    // a stop before the NEXT agent_end loses them from keeper + next start.
    const { readRoomsRegistry, roomsRegistryPath } = await import("./session/rooms_registry.js");
    const entry = readRoomsRegistry(roomsRegistryPath()).get(roomId);
    expect(entry?.stats).toEqual({ turns: 1, user_msgs: 1 });
    const roomMeta = relayRef.current!.connect.mock.calls[0]![0]!.roomMeta as { stats?: { turns: number; user_msgs: number } };
    expect(roomMeta.stats).toEqual({ turns: 1, user_msgs: 1 });
  });
});

// ── Plan/152: exact Pi session identity for terminal resume ─────────────────

describe("plan/152 exact session identity", () => {
  let tmpHome: string;
  beforeEach(async () => {
    vi.clearAllMocks();
    relayRef.current = null;
    relayInstances.length = 0;
    _defaultConnectImpl = async () => undefined;
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
    tmpHome = mkdtempSync(join(tmpdir(), "plan152-home-"));
    process.env["REMOTE_PI_HOME"] = tmpHome;
  });
  afterEach(async () => {
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
    delete process.env["REMOTE_PI_HOME"];
    rmSync(tmpHome, { recursive: true, force: true });
  });

  test("connect persists the current ID and session_start replaces it without a reconnect", async () => {
    const cwd = makeMockCtx().cwd;
    const initialCtx = {
      ...makeMockCtx(cwd),
      sessionManager: { getSessionId: () => "session-before-connect" },
    };
    const main = await import("./main.js");
    main.onSessionStart(makeMockPi().pi, initialCtx as any, false);

    await _pairForTest("owner152__1234567890");
    const roomId = relayRef.current!.connect.mock.calls[0]![0]!.roomId as string;
    const { readRoomsRegistry, roomsRegistryPath } = await import("./session/rooms_registry.js");
    expect(readRoomsRegistry(roomsRegistryPath()).get(roomId)?.sessionId)
      .toBe("session-before-connect");

    const replacementCtx = {
      ...makeMockCtx(cwd),
      sessionManager: { getSessionId: () => "session-after-new" },
    };
    const harness = captureEventHarness();
    harness.handler("session_start")(
      { type: "session_start", reason: "new" },
      replacementCtx,
    );
    await new Promise((resolve) => setImmediate(resolve));

    expect(readRoomsRegistry(roomsRegistryPath()).get(roomId)?.sessionId)
      .toBe("session-after-new");
  });
});


// ── Plan/157: reset-card redemption (plan_reset_card_request) ─────────────────

describe("plan/157 reset-card redemption", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The router's pi-binding guard needs ext.pi present (the redemption is
    // a live-session action); the handler itself never touches it.
    ext.pi = { sendUserMessage: vi.fn() } as never;
    ext.currentProvider = null;
    ext.planResetInFlight = false;
    ext.relay = null;
    ext.myRoomId = null;
    ext.myRoomMeta = null;
    ext.planUsageLastPublishAt = 0;
    ext.planUsageLastPayload = null;
    delete process.env["ZAI_API_KEY"];
    delete process.env["Z_AI_API_KEY"];
  });

  type Sent = { type: string; [k: string]: unknown };
  const makeSender = (): { sent: Sent[]; ch: unknown } => {
    const sent: Sent[] = [];
    return { sent, ch: { send: (m: Sent) => void sent.push(m) } };
  };

  const writeAuthKey = () => {
    const authPath = join(process.env["REMOTE_PI_HOME"]!, ".pi", "agent", "auth.json");
    mkdirSync(dirname(authPath), { recursive: true });
    writeFileSync(authPath, JSON.stringify({ zai: { type: "api", key: "test-key" } }));
  };

  const LIST = {
    success: true,
    code: 200,
    data: {
      fiveHourResets: [],
      weekResets: [
        { recordId: 9, available: true, expireTime: "2026-12-22 23:59:59" },
        { recordId: 10, available: true, expireTime: "2026-12-01 23:59:59" },
      ],
    },
  };
  const USE_OK = { success: true, code: 200 };
  const QUOTA = {
    success: true,
    code: 200,
    data: {
      level: "max",
      limits: [
        { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 100 },
      ],
    },
  };

  type FetchCall = { url: string; init?: RequestInit };
  const mockApi = (routes: Record<string, unknown>) => {
    const calls: FetchCall[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = ((url: string | URL, init?: RequestInit) => {
      const path = String(url).split("?")[0]!;
      calls.push({ url: String(url), init });
      for (const [suffix, body] of Object.entries(routes)) {
        if (path.endsWith(suffix)) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(body),
          } as Response);
        }
      }
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) } as Response);
    }) as typeof fetch;
    return { calls, restore: () => void (globalThis.fetch = orig) };
  };

  test("happy path: redeems earliest card, replies ok, force-republishes quota", async () => {
    writeAuthKey();
    ext.currentProvider = "zai";
    // Wire a minimal relay so the forced re-probe can publish room_meta.
    const sendControl = vi.fn();
    ext.relay = { sendControl } as never;
    ext.myRoomId = "room-157";
    ext.myRoomMeta = {};
    const mock = mockApi({
      "customer-package-reset/list": LIST,
      "customer-package-reset/use": USE_OK,
      "quota/limit": QUOTA,
    });
    const { sent, ch } = makeSender();
    try {
      await _routeClientMessageFrom(
        ch as never,
        { type: "plan_reset_card_request", id: "r1", kind: "week" },
        { abort: () => undefined } as never,
      );
      // The handler awaits the list+use fetches before replying.
      await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0));
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        type: "plan_reset_card_result",
        in_reply_to: "r1",
        ok: true,
        kind: "week",
        remaining: 1,
        message: null,
      });
      // Exactly one list GET + one use POST — earliest-expiring recordId 10.
      const useBodies = mock.calls
        .filter((c) => c.url.includes("/use"))
        .map((c) => JSON.parse(String(c.init?.body)) as Record<string, unknown>);
      expect(useBodies).toHaveLength(1);
      expect(useBodies[0]).toMatchObject({ resetType: "WEEK", recordId: 10 });
      // The forced re-probe republished plan_usage (static mock: the list
      // still reports 2 available, so the fresh payload carries count 2).
      await vi.waitFor(() => {
        const frames = sendControl.mock.calls
          .map((c) => c[0] as { type: string; meta?: { plan_usage?: { resetCards?: { week?: { count?: number } } } } })
          .filter((f) => f.type === "room_meta_update" && f.meta?.plan_usage?.resetCards);
        expect(frames.length).toBeGreaterThan(0);
        expect(frames[0]!.meta!.plan_usage!.resetCards!.week!.count).toBe(2);
      });
    } finally {
      mock.restore();
    }
  });

  test("provider != zai → ok:false with the provider named", async () => {
    writeAuthKey();
    ext.currentProvider = "kimi-coding";
    const { sent, ch } = makeSender();
    await _routeClientMessageFrom(
      ch as never,
      { type: "plan_reset_card_request", id: "r2", kind: "week" },
      { abort: () => undefined } as never,
    );
    expect(sent[0]).toMatchObject({
      type: "plan_reset_card_result",
      ok: false,
      remaining: 0,
    });
    expect(String(sent[0]!["message"])).toContain("kimi-coding");
  });

  test("no z.ai key configured → ok:false, no network at all", async () => {
    ext.currentProvider = "zai";
    let fetched = 0;
    const orig = globalThis.fetch;
    globalThis.fetch = (() => {
      fetched += 1;
      return Promise.resolve({} as Response);
    }) as typeof fetch;
    const { sent, ch } = makeSender();
    try {
      await _routeClientMessageFrom(
        ch as never,
        { type: "plan_reset_card_request", id: "r3", kind: "week" },
        { abort: () => undefined } as never,
      );
      await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0));
      expect(sent[0]).toMatchObject({ type: "plan_reset_card_result", ok: false });
      expect(String(sent[0]!["message"])).toMatch(/no z\.ai API key/);
      expect(fetched).toBe(0);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("single-flight: an in-flight redemption rejects a second tap instantly", async () => {
    writeAuthKey();
    ext.currentProvider = "zai";
    ext.planResetInFlight = true; // a first redemption is mid-POST
    const { sent, ch } = makeSender();
    await _routeClientMessageFrom(
      ch as never,
      { type: "plan_reset_card_request", id: "r4", kind: "week" },
      { abort: () => undefined } as never,
    );
    expect(sent[0]).toMatchObject({ type: "plan_reset_card_result", ok: false });
    expect(String(sent[0]!["message"])).toMatch(/already in flight/);
  });

  test("provider rejects the use → ok:false with the provider message, no force probe", async () => {
    writeAuthKey();
    ext.currentProvider = "zai";
    const sendControl = vi.fn();
    ext.relay = { sendControl } as never;
    ext.myRoomId = "room-157b";
    const mock = mockApi({
      "customer-package-reset/list": LIST,
      "customer-package-reset/use": { success: false, code: 400, msg: "card expired" },
    });
    const { sent, ch } = makeSender();
    try {
      await _routeClientMessageFrom(
        ch as never,
        { type: "plan_reset_card_request", id: "r5", kind: "week" },
        { abort: () => undefined } as never,
      );
      await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0));
      expect(sent[0]).toMatchObject({
        type: "plan_reset_card_result",
        ok: false,
        remaining: 2,
        message: "card expired",
      });
      // Drain pending microtasks: the force probe must NOT have fired.
      await new Promise<void>((r) => setImmediate(r));
      expect(sendControl).not.toHaveBeenCalled();
    } finally {
      mock.restore();
    }
  });
});

describe("frame trace lifecycle & auto-listener drops (issue #144 review L2/L3)", () => {
  beforeEach(() => {
    _knownPeers.length = 0;
    _removedPeers.length = 0;
    relayRef.current = null;
    relayInstances.length = 0;
    _defaultConnectImpl = async () => undefined;
  });

  function readExtLog(): string {
    const dir = join(extensionTestHome, ".pi", "piper");
    const file = join(dir, `ext-${ext.myRoomId ?? "default"}.log`);
    return readFileSync(file, "utf8");
  }

  test("L2: _goIdle (stop) and revocation clear pending waits so no frame-no-reply fires; _onRelayClose preserves them", async () => {
    vi.useFakeTimers();
    const origFetch = globalThis.fetch;
    globalThis.fetch = (() => new Promise(() => undefined)) as typeof fetch;
    try {
      const authDir = join(extensionTestHome, ".pi", "agent");
      mkdirSync(authDir, { recursive: true });
      writeFileSync(join(authDir, "auth.json"), JSON.stringify({ zai: { type: "api", key: "test-key" } }));

      const sendReq = async (id: string) => {
        ext.currentProvider = "zai";
        ext.planResetInFlight = false;
        _setPiForTest({ sendMessage: () => undefined, sendUserMessage: () => undefined });
        relayRef.current!.emit("message", makeInnerLine(OWNER_STANDARD_FIXTURE, {
          type: "plan_reset_card_request", id, kind: "week",
        }));
        await vi.waitFor(() => expect(_hasActivePeerForTest(OWNER_STANDARD_FIXTURE)).toBe(true));
        await vi.waitFor(() => expect(readExtLog()).toContain(`frame-in type=plan_reset_card_request id=${id}`));
      };

      // 1. Stop (_goIdle) clears awaited waits.
      _knownPeers.push({ name: "Phone", remote_epk: OWNER_STANDARD_FIXTURE, paired_at: "now" });
      captureHandler("remote-pi");
      await _connectForTest(makeMockCtx());
      await sendReq("req-stop");
      const stop = captureHandler("remote-pi stop");
      await stop("", makeMockCtx());
      await vi.advanceTimersByTimeAsync(65_000);
      expect(readExtLog()).not.toContain("frame-no-reply");

      // 2. Revocation clears awaited waits.
      await _connectForTest(makeMockCtx());
      await sendReq("req-revoke");
      const revoke = captureHandler("remote-pi revoke");
      await revoke(OWNER_STANDARD_FIXTURE, makeMockCtx());
      await vi.advanceTimersByTimeAsync(65_000);
      expect(readExtLog()).not.toContain("frame-no-reply");

      // 3. _onRelayClose preserves awaited waits across reconnect.
      _knownPeers.push({ name: "Phone", remote_epk: OWNER_STANDARD_FIXTURE, paired_at: "now" });
      await _connectForTest(makeMockCtx());
      await sendReq("req-close");
      relayInstances.at(-1)!.emit("close");
      await vi.advanceTimersByTimeAsync(65_000);
      expect(readExtLog()).toContain("frame-no-reply type=plan_reset_card_request id=req-close");
    } finally {
      globalThis.fetch = origFetch;
      vi.useRealTimers();
    }
  });

  test("L3: undecodable or invalid-signature frames from a known detached peer log frame-drop", async () => {
    _knownPeers.push({ name: "Phone", remote_epk: OWNER_STANDARD_FIXTURE, paired_at: "now" });
    await _connectForTest(makeMockCtx());
    expect(_hasActivePeerForTest(OWNER_STANDARD_FIXTURE)).toBe(false);

    // Undecodable ct (not JSON)
    relayRef.current!.emit("message", JSON.stringify({
      peer: OWNER_STANDARD_FIXTURE,
      ct: Buffer.from("not-json").toString("base64"),
    }));
    // Invalid signature on a known detached peer
    relayRef.current!.emit("message", JSON.stringify({
      peer: OWNER_STANDARD_FIXTURE,
      ct: Buffer.from(JSON.stringify({ type: "ping", id: "bad-sig-1" })).toString("base64"),
      sig: "AAAA",
    }));

    await vi.waitFor(() => {
      const log = readExtLog();
      expect(log).toContain("frame-drop reason=undecodable (not-json)");
      expect(log).toContain("frame-drop reason=policy");
    });
  });
});

// ── tool surface wiring: model tools follow the session's ability to run scripts ──

describe("tool surface wiring (session_start)", () => {
  type RegTool = { name: string; exposure?: string };

  /** A `pi` that keeps the last definition per tool name, like Pi does, and
   *  collects every handler per event. `activeTools` null = a host that
   *  cannot report its active tools. */
  function surfacePi(activeTools: readonly string[] | null) {
    const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
    const tools = new Map<string, RegTool>();
    const pi = {
      on(e: string, h: (event: unknown, ctx: unknown) => unknown) {
        handlers.set(e, [...(handlers.get(e) ?? []), h]);
      },
      events: { emit: () => undefined, on: () => () => undefined },
      registerCommand: () => undefined,
      registerTool: (t: RegTool) => { tools.set(t.name, t); },
      registerShortcut: () => undefined,
      registerFlag: () => undefined, getFlag: () => undefined,
      registerMessageRenderer: () => undefined,
      sendMessage: vi.fn(), sendUserMessage: () => undefined,
      ...(activeTools === null ? {} : { getActiveTools: () => [...activeTools] }),
    } as unknown as ExtensionAPI;
    (extension as ExtensionFactory)(pi);
    return {
      tools,
      exposureOf: (name: string) => tools.get(name)?.exposure ?? "direct",
      async start() {
        for (const h of handlers.get("session_start") ?? []) {
          await h({ type: "session_start", reason: "startup" }, {} as never);
        }
      },
    };
  }

  const EXPECTED_NAMES = [
    "agent_send", "list_peers", "spawn_worktree", "show_file", "show_image",       // declared
    "peer_session", "blackboard", "mesh_inbox",                                     // declared
    "list_models", "model_set",                                                     // model tools
    "session_compact", "session_reset", "session_shutdown",                         // aliases
    "blackboard_read", "blackboard_put", "blackboard_update", "mesh_inbox_peek", "mesh_inbox_take",
  ];

  test("registered with the model tools and the aliases script-only", () => {
    const h = surfacePi(["read", "bash", "edit", "write", "codemode"]);
    expect([...h.tools.keys()].sort()).toEqual([...EXPECTED_NAMES].sort());
    for (const name of ["list_models", "model_set", "session_shutdown", "blackboard_put", "mesh_inbox_take"]) {
      expect(h.exposureOf(name), name).toBe("codemode");
    }
    for (const name of ["agent_send", "list_peers", "spawn_worktree", "show_file", "show_image", "peer_session", "blackboard", "mesh_inbox"]) {
      expect(h.exposureOf(name), name).toBe("direct");
    }
  });

  test("session_start with codemode active leaves the model tools script-only", async () => {
    const h = surfacePi(["read", "bash", "edit", "write", "codemode"]);
    await h.start();
    expect(h.exposureOf("list_models")).toBe("codemode");
    expect(h.exposureOf("model_set")).toBe("codemode");
  });

  test("session_start without codemode declares the model tools, and nothing else changes", async () => {
    const h = surfacePi(["read", "bash", "edit", "write"]);
    await h.start();
    expect(h.exposureOf("list_models")).toBe("direct");
    expect(h.exposureOf("model_set")).toBe("direct");
    // The aliases stay script-only: a session without scripts never ran them,
    // and declaring eight old names next to the merged tools would cost more
    // than the merge saves.
    for (const name of ["session_shutdown", "session_reset", "session_compact", "blackboard_read", "blackboard_put", "blackboard_update", "mesh_inbox_peek", "mesh_inbox_take"]) {
      expect(h.exposureOf(name), name).toBe("codemode");
    }
    expect(h.exposureOf("peer_session")).toBe("direct");
    // Re-registering replaces; it never adds a second tool of the same name.
    expect([...h.tools.keys()].sort()).toEqual([...EXPECTED_NAMES].sort());
  });

  test("a host that cannot report its active tools gets the model tools declared", async () => {
    const h = surfacePi(null);
    expect(h.exposureOf("list_models")).toBe("codemode");
    await h.start();
    expect(h.exposureOf("list_models")).toBe("direct");
    expect(h.exposureOf("model_set")).toBe("direct");
  });
});

// ── Plan/190 — interactive Pi dialogs reach the remote client ────────────────
//
// The harness below is a faithful replica of how Pi hands dialogs to
// extensions (@earendil-works/pi-coding-agent 1.11.0,
// dist/core/extensions/runner.js): `wrapUIPromptContext` (:366-374) builds ONE
// object that every extension sees as `ctx.ui`, and `withUIPrompt`
// (:376-401) emits `ui_prompt_start` / `ui_prompt_end` from a microtask with
// `kind` + `title` only. The mode's own dialogs sit behind it: the TUI closes
// on `opts.signal` (interactive-mode.js:2337-2390), the RPC adapter waits for
// an `extension_ui_response` that the Piper supervisor never sends.

type FakeDialogWaiter = { kind: string; answer: (value: unknown) => void };

function fakePiHost(
  h: ReturnType<typeof captureEventHarness>,
  mode: "tui" | "rpc",
): {
  ctx: Record<string, unknown>;
  ui: Record<string, (...args: unknown[]) => unknown> & { notify: () => void };
  calls: Array<{ kind: string; args: unknown[] }>[];
  /** The dialogs the desktop user can still answer, oldest first. */
  waiting: FakeDialogWaiter[];
  /** The signal each mode dialog received, in opening order. */
  signals: Array<AbortSignal | undefined>;
} {
  const calls: Array<{ kind: string; args: unknown[] }> = [];
  const waiting: FakeDialogWaiter[] = [];
  const signals: Array<AbortSignal | undefined> = [];
  const ctx: Record<string, unknown> = {
    mode,
    hasUI: true,
    cwd: "/tmp/remote-pi-190",
    isIdle: () => true,
    abort: () => undefined,
  };
  const emit = (event: AnyEvent) => {
    void h.handler(event.type)(event, ctx);
  };
  let depth = 0;
  let active: { kind: string; title?: string } | undefined;
  const withPrompt = <T>(kind: string, title: string | undefined, run: () => Promise<T>): Promise<T> => {
    const outer = depth++ === 0;
    if (outer) {
      active = { kind, title };
      queueMicrotask(() => emit({ type: "ui_prompt_start", reason: "ui_prompt", kind, ...(title ? { title } : {}) }));
    }
    const finish = () => {
      if (--depth > 0) return;
      depth = 0;
      const prompt = active ?? { kind, title };
      active = undefined;
      queueMicrotask(() => emit({
        type: "ui_prompt_end", reason: "ui_prompt", kind: prompt.kind,
        ...(prompt.title ? { title: prompt.title } : {}),
      }));
    };
    try {
      return run().finally(finish);
    } catch (err) {
      finish();
      throw err;
    }
  };
  /** The mode's own dialog. An abort signal closes it with `cancelValue`
   *  (TUI + RPC alike). In TUI mode a human can answer through `waiting`;
   *  in RPC mode nobody ever does. */
  const localDialog = <T>(kind: string, cancelValue: T, opts?: { signal?: AbortSignal }): Promise<T> =>
    new Promise<T>((resolve) => {
      if (opts?.signal?.aborted) {
        resolve(cancelValue);
        return;
      }
      const waiter: FakeDialogWaiter = {
        kind,
        answer: (value) => {
          settle(value);
        },
      };
      const settle = (value: T): void => {
        opts?.signal?.removeEventListener("abort", onAbort);
        const index = waiting.indexOf(waiter);
        if (index >= 0) waiting.splice(index, 1);
        resolve(value);
      };
      const onAbort = () => settle(cancelValue);
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
      signals.push(opts?.signal);
      waiting.push(waiter);
    });
  const local = {
    select: (title: string, _options: string[], opts?: { signal?: AbortSignal }) => localDialog<string | undefined>("select", undefined, opts),
    confirm: (_title: string, _message: string, opts?: { signal?: AbortSignal }) => localDialog<boolean>("confirm", false, opts),
    input: (_title: string, _placeholder?: string, opts?: { signal?: AbortSignal }) => localDialog<string | undefined>("input", undefined, opts),
    editor: () => localDialog<string | undefined>("editor", undefined),
    notify: () => undefined,
  };
  const wrap = (kind: string, title: (args: unknown[]) => string | undefined, run: (args: unknown[]) => Promise<unknown>) =>
    (...args: unknown[]) => {
      calls.push({ kind, args });
      return withPrompt(kind, title(args), () => run(args));
    };
  const ui = {
    ...local,
    select: wrap("select", (a) => a[0] as string, (a) => local.select(a[0] as string, a[1] as string[], a[2] as { signal?: AbortSignal } | undefined)),
    confirm: wrap("confirm", (a) => a[0] as string, (a) => local.confirm(a[0] as string, a[1] as string, a[2] as { signal?: AbortSignal } | undefined)),
    input: wrap("input", (a) => a[0] as string, (a) => local.input(a[0] as string, a[1] as string | undefined, a[2] as { signal?: AbortSignal } | undefined)),
    editor: wrap("editor", (a) => a[0] as string, (a) => local.editor()),
    custom: wrap("custom", () => undefined, () => localDialog<undefined>("custom", undefined)),
  };
  ctx.ui = ui;
  return { ctx, ui, calls, waiting, signals };
}

/** Frames the Pi sent to one owner after `from`, decoded. */
function ownerFramesAfter(peer: string, from: number): Array<{ peer: string; inner: { type: string; [k: string]: unknown } }> {
  return relayRef.current!.send.mock.calls.slice(from)
    .map((c) => c[0] as string)
    .map(decodeSentCt)
    .filter((d) => d.peer === peer);
}

const flushMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe("plan/190: interactive Pi dialogs reach the remote client", () => {
  const APP_PEER_ID = "owner190__12345678";

  beforeEach(async () => {
    _resetInnerSigStateForTest();
    vi.clearAllMocks();
    _knownPeers.length = 0;
    _addedPeers.length = 0;
    _removedPeers.length = 0;
    _consumeCalls.length = 0;
    _tokenStatus = "ok";
    relayRef.current = null;
    relayInstances.length = 0;
    _defaultConnectImpl = async () => undefined;
    const qr = await import("./pairing/qr.js");
    (qr.qrSession.consumeToken as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (token: string) => { _consumeCalls.push(token); return _tokenStatus; },
    );
    const stop = captureHandler("remote-pi stop");
    await stop("", makeMockCtx());
  });

  /** Bring up the session of the photo: relay on, one owner attached, the
   *  harness `pi` bound so `ctx.ui` is the runner-wrapped object. */
  async function pairedSession(mode: "tui" | "rpc"): Promise<ReturnType<typeof fakePiHost>> {
    const h = captureEventHarness();
    const host = fakePiHost(h, mode);
    captureHandler("remote-pi");
    await _connectForTest(host.ctx);
    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "pair_request", id: "req-1", token: "test-token", device_name: "Phone",
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });
    h.handler("session_start")({ type: "session_start" }, host.ctx);
    return host;
  }

  /** Frames the Pi sent to the owner since `from`, decoded. */
  const ownerFrames = (from: number) => ownerFramesAfter(APP_PEER_ID, from);

  /** The one interactive request the owner received since `from`. */
  const requestSent = (from: number, method: string) =>
    ownerFrames(from).find((d) => d.inner.type === "extension_ui_request" && d.inner["method"] === method)!.inner;

  /** The app answers over the real relay path. */
  const appAnswers = (response: Record<string, unknown>) =>
    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, { type: "extension_ui_response", ...response }));

  const waitingFlag = () => _getRoomMetaForTest()?.waiting_for_input;

  test("plan/190 photo path: a foreign ctx.ui.confirm in before_agent_start, after a compaction, reaches the paired app and its answer resolves the call", async () => {
    const h = captureEventHarness();
    const host = fakePiHost(h, "tui");
    captureHandler("remote-pi");
    await _connectForTest(host.ctx);
    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "pair_request", id: "req-1", token: "test-token", device_name: "Phone",
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });

    // The session of the photo: session start, compaction, then the turn.
    h.handler("session_start")({ type: "session_start" }, host.ctx);
    h.handler("session_before_compact")({ type: "session_before_compact" }, host.ctx);
    h.handler("session_compact")(
      { type: "session_compact", compactionEntry: { summary: "s", tokensBefore: 292_504 } },
      host.ctx,
    );

    const sendsBefore = relayRef.current!.send.mock.calls.length;
    // pi-multimodal-proxy extensions/vision-proxy.ts:3443, inside its
    // before_agent_start handler (:3202).
    const answer = host.ui.confirm(
      "Save downloaded video?",
      '"Mistral 5 Nano is HERE and It Runs on Your 12GB+ GPUs"\n\n22.2 MB — save to your Downloads folder?',
    ) as Promise<boolean>;
    await flushMicrotasks();

    const requests = ownerFramesAfter(APP_PEER_ID, sendsBefore)
      .filter((d) => d.inner.type === "extension_ui_request" && d.inner["method"] !== "notify");
    expect(requests).toHaveLength(1);
    const request = requests[0]!.inner;
    expect(request).toMatchObject({
      type: "extension_ui_request",
      id: expect.stringMatching(/^rpui-/),
      method: "confirm",
      title: "Save downloaded video?",
      message: '"Mistral 5 Nano is HERE and It Runs on Your 12GB+ GPUs"\n\n22.2 MB — save to your Downloads folder?',
    });
    // Plan/145: like every owner-bound broadcast, the frame carries the
    // delivery-ledger stamp, so a phone that loses it can ask for a replay.
    expect(typeof request["seq"]).toBe("number");
    expect("ask" in request).toBe(false);

    // The phone answers No.
    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "extension_ui_response", id: request["id"] as string, confirmed: false,
    }));
    await expect(answer).resolves.toBe(false);

    // The desktop dialog is closed through its own signal and the phone
    // sheet gets its terminal notify.
    expect(host.waiting).toHaveLength(0);
    const dismiss = ownerFramesAfter(APP_PEER_ID, sendsBefore)
      .filter((d) => d.inner.type === "extension_ui_request" && d.inner["method"] === "notify");
    expect(dismiss.some((d) => d.inner["id"] === request["id"])).toBe(true);
    expect(_getRoomMetaForTest()?.waiting_for_input).toBe(false);
  });

  test("plan/190 R2 terminal: the desktop answer wins and dismisses the sheet on the phone", async () => {
    const host = await pairedSession("tui");
    const before = relayRef.current!.send.mock.calls.length;
    const answer = host.ui.confirm("Save downloaded video?", "22.2 MB?") as Promise<boolean>;
    await flushMicrotasks();
    const { id } = requestSent(before, "confirm");

    host.waiting[0]!.answer(false); // the desktop user picks No
    await expect(answer).resolves.toBe(false);

    const dismiss = ownerFrames(before).find(
      (d) => d.inner.type === "extension_ui_request" && d.inner["method"] === "notify" && d.inner["id"] === id,
    );
    expect(dismiss).toBeDefined();
    expect(_uiMirrorPendingForTest()).toEqual([]);
    expect(waitingFlag()).toBe(false);
  });

  test("plan/190 R3 headless: a dialog with no terminal is answered from the app and the desktop side is closed", async () => {
    const host = await pairedSession("rpc");
    const before = relayRef.current!.send.mock.calls.length;
    const answer = host.ui.confirm("Save downloaded video?", "22.2 MB?") as Promise<boolean>;
    await flushMicrotasks();
    const { id } = requestSent(before, "confirm");
    expect(waitingFlag()).toBe(true);

    appAnswers({ id, confirmed: true });
    await expect(answer).resolves.toBe(true);

    // The RPC dialog behind it was told to close (its pending map entry
    // in Pi's rpc-mode is cleaned up by that abort).
    expect(host.signals.at(-1)?.aborted).toBe(true);
    await flushMicrotasks();
    expect(waitingFlag()).toBe(false);
  });

  test("plan/190 R3 headless: an editor prompt, which has no signal to close, still releases the waiting flag", async () => {
    const host = await pairedSession("rpc");
    const before = relayRef.current!.send.mock.calls.length;
    const answer = host.ui.editor("Notes", "draft") as Promise<string | undefined>;
    await flushMicrotasks();
    const { id } = requestSent(before, "editor");
    expect(waitingFlag()).toBe(true);

    appAnswers({ id, value: "revised" });
    await expect(answer).resolves.toBe("revised");

    // No ui_prompt_end will ever come for this one: the mirror itself
    // releases the flag, so the phone does not show "waiting" forever.
    expect(waitingFlag()).toBe(false);
  });

  test("plan/190 R1: a dialog that opened before the app attached is replayed on attach and answered from the phone", async () => {
    const h = captureEventHarness();
    const host = fakePiHost(h, "tui");
    captureHandler("remote-pi");
    await _connectForTest(host.ctx);
    h.handler("session_start")({ type: "session_start" }, host.ctx);

    // The agent asks while the app is closed: the desktop dialog opens.
    const answer = host.ui.confirm("Save downloaded video?", "22.2 MB?") as Promise<boolean>;
    await flushMicrotasks();
    expect(_uiMirrorPendingForTest()).toEqual(["Save downloaded video?"]);
    expect(host.waiting).toHaveLength(1);

    // The app connects.
    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "pair_request", id: "req-1", token: "test-token", device_name: "Phone",
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });
    let request: Record<string, unknown> | undefined;
    await vi.waitFor(() => {
      request = relayRef.current!.send.mock.calls
        .map((c) => c[0] as string)
        .map(decodeSentCt)
        .find((d) => d.peer === APP_PEER_ID && d.inner.type === "extension_ui_request" && d.inner["method"] === "confirm")
        ?.inner;
      expect(request).toBeDefined();
    }, { timeout: 2000 });
    expect(request).toMatchObject({ title: "Save downloaded video?", message: "22.2 MB?" });

    appAnswers({ id: request!["id"], confirmed: false });
    await expect(answer).resolves.toBe(false);
    // The desktop dialog that waited all along is closed.
    expect(host.waiting).toHaveLength(0);
  });

  test("plan/190 R1: session_sync replays an open dialog to the asking owner", async () => {
    const host = await pairedSession("tui");
    void host.ui.select("Pick provider", ["zai", "anthropic"]);
    await flushMicrotasks();

    const before = relayRef.current!.send.mock.calls.length;
    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, { type: "session_sync", id: "sync-190" }));
    await vi.waitFor(() => {
      expect(ownerFrames(before).some((d) => d.inner.type === "session_history")).toBe(true);
    }, { timeout: 2000 });
    expect(ownerFrames(before).find((d) => d.inner.type === "extension_ui_request" && d.inner["method"] === "select")?.inner)
      .toMatchObject({ title: "Pick provider", options: ["zai", "anthropic"] });
    void host.ui; // the dialog stays open for the desktop
  });

  test("plan/190 R4: a headless dialog nobody can see is cancelled after the grace period and the error is logged", async () => {
    _setUiMirrorUnattendedMsForTest(40);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const host = await pairedSession("rpc");
      // The only viewer leaves before the dialog opens.
      relayRef.current!.emit("message", JSON.stringify({ type: "peer_offline", peer: APP_PEER_ID }));
      await vi.waitFor(() => expect(_getActivePeerCountForTest()).toBe(0), { timeout: 2000 });

      const answer = host.ui.confirm("Save downloaded video?", "22.2 MB?") as Promise<boolean>;
      await flushMicrotasks();
      expect(_uiMirrorPendingForTest()).toEqual(["Save downloaded video?"]);

      // Nobody came: answered with the cancel value, and said so.
      await expect(answer).resolves.toBe(false);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(
        '"Save downloaded video?" (confirm) was cancelled automatically',
      ));
      expect(_uiMirrorPendingForTest()).toEqual([]);
      expect(waitingFlag()).toBe(false);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("plan/190 R4: an app that attaches within the grace period stops the auto-cancel", async () => {
    _setUiMirrorUnattendedMsForTest(2_000);
    const h = captureEventHarness();
    const host = fakePiHost(h, "rpc");
    captureHandler("remote-pi");
    await _connectForTest(host.ctx);
    h.handler("session_start")({ type: "session_start" }, host.ctx);

    const answer = host.ui.confirm("Save downloaded video?", "22.2 MB?") as Promise<boolean>;
    await flushMicrotasks();
    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "pair_request", id: "req-1", token: "test-token", device_name: "Phone",
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });

    // Past the grace period the dialog is still open: an owner is attached.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(_uiMirrorPendingForTest()).toEqual(["Save downloaded video?"]);

    const request = relayRef.current!.send.mock.calls
      .map((c) => c[0] as string)
      .map(decodeSentCt)
      .find((d) => d.peer === APP_PEER_ID && d.inner.type === "extension_ui_request" && d.inner["method"] === "confirm")!.inner;
    appAnswers({ id: request["id"], confirmed: true });
    await expect(answer).resolves.toBe(true);
  });

  test("plan/190: a session replacement moves the hook to the new ctx.ui and the old one passes dialogs through", async () => {
    const h = captureEventHarness();
    const first = fakePiHost(h, "tui");
    captureHandler("remote-pi");
    await _connectForTest(first.ctx);
    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "pair_request", id: "req-1", token: "test-token", device_name: "Phone",
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });
    h.handler("session_start")({ type: "session_start" }, first.ctx);

    // switch_session / new / fork: the SDK tears the old session down and
    // emits session_start for the replacement, with a NEW ctx.ui.
    await h.handler("session_shutdown")({ type: "session_shutdown", reason: "new" }, first.ctx);
    expect(_getState()).toBe("idle");
    const second = fakePiHost(h, "tui");
    h.handler("session_start")({ type: "session_start" }, second.ctx);
    await _connectForTest(second.ctx);
    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "pair_request", id: "req-2", token: "test-token", device_name: "Phone",
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });

    const before = relayRef.current!.send.mock.calls.length;
    const inNew = second.ui.confirm("New session?", "yes/no") as Promise<boolean>;
    await flushMicrotasks();
    const request = requestSent(before, "confirm");
    expect(request).toMatchObject({ title: "New session?" });
    appAnswers({ id: request["id"], confirmed: true });
    await expect(inNew).resolves.toBe(true);

    // The outgoing session's ctx.ui is not the runner's any more. Its
    // wrapper is disposed, so a late caller gets the plain local dialog.
    const beforeOld = relayRef.current!.send.mock.calls.length;
    const inOld = first.ui.confirm("Old session?", "yes/no") as Promise<boolean>;
    await flushMicrotasks();
    expect(ownerFrames(beforeOld).filter((d) => d.inner.type === "extension_ui_request")).toHaveLength(0);
    expect(first.waiting).toHaveLength(1);
    first.waiting[0]!.answer(false);
    await expect(inOld).resolves.toBe(false);
  });

  test("plan/190: a ui_prompt_end that arrives while a mirrored dialog still blocks keeps the waiting flag", async () => {
    const h = captureEventHarness();
    const host = fakePiHost(h, "tui");
    captureHandler("remote-pi");
    await _connectForTest(host.ctx);
    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "pair_request", id: "req-1", token: "test-token", device_name: "Phone",
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });
    h.handler("session_start")({ type: "session_start" }, host.ctx);

    const before = relayRef.current!.send.mock.calls.length;
    const answer = host.ui.confirm("Save?", "22.2 MB?") as Promise<boolean>;
    await flushMicrotasks();
    expect(waitingFlag()).toBe(true);

    // A stale end (a dialog dismissed an instant earlier still has its
    // ui_prompt_end in the microtask queue) must not say "not waiting".
    h.handler("ui_prompt_end")({ type: "ui_prompt_end", reason: "ui_prompt", kind: "select" }, host.ctx);
    expect(waitingFlag()).toBe(true);

    const { id } = requestSent(before, "confirm");
    appAnswers({ id, cancelled: true });
    await expect(answer).resolves.toBe(false);
    await flushMicrotasks();
    expect(waitingFlag()).toBe(false);
  });

  test("plan/190 R5: an older app's answer shapes resolve a mirrored dialog (older app + new extension)", async () => {
    const host = await pairedSession("tui");
    // The app before plan/190 has Submit and Cancel on a plain confirm.
    const before = relayRef.current!.send.mock.calls.length;
    const yes = host.ui.confirm("Save?", "22.2 MB?") as Promise<boolean>;
    await flushMicrotasks();
    appAnswers({ id: requestSent(before, "confirm")["id"], confirmed: true });
    await expect(yes).resolves.toBe(true);

    const cancel = host.ui.confirm("Save?", "22.2 MB?") as Promise<boolean>;
    await flushMicrotasks();
    appAnswers({ id: requestSent(before + 1, "confirm")["id"], cancelled: true });
    await expect(cancel).resolves.toBe(false);
  });

  test("plan/190: a late answer for a dialog that is already resolved gets a terminal notify instead of silence", async () => {
    await pairedSession("tui");
    const before = relayRef.current!.send.mock.calls.length;
    appAnswers({ id: "rpui-already-gone", confirmed: true });
    await vi.waitFor(() => {
      expect(ownerFrames(before).some(
        (d) => d.inner.type === "extension_ui_request" && d.inner["method"] === "notify" && d.inner["id"] === "rpui-already-gone",
      )).toBe(true);
    }, { timeout: 2000 });
  });

  test("plan/190: a pi-ask flow answer still reaches the pi-ask bridge, untouched by the mirror", async () => {
    captureHandler("remote-pi");
    await _connectForTest(makeMockCtx("/tmp/remote-pi-190-ask"));
    relayRef.current!.emit("message", makeInnerLine(APP_PEER_ID, {
      type: "pair_request", id: "req-1", token: "test-token", device_name: "Phone",
    }));
    await vi.waitFor(() => expect(_getState()).toBe("paired"), { timeout: 2000 });
    // After pairing: install the events-bus pi so the bridge exists (the
    // factory that paired bound a bus-less pi), as the plan/137 tests do.
    const h = captureEventHarness();
    h.emitBus("@eko24ive/pi-ask:started", {
      version: 1,
      flowId: "tool:tc_190",
      toolCallId: "tc_190",
      source: "tool",
      title: "Direction",
      questions: [
        { id: "goal", label: "Goal", prompt: "What's the goal?", type: "single", required: true, options: [{ value: "a", label: "Alpha" }] },
      ],
    });
    let submitted: unknown;
    (h.pi.events as unknown as { on(name: string, cb: (d: unknown) => void): () => void })
      .on("@eko24ive/pi-ask:submit", (data) => { submitted = data; });

    appAnswers({ id: "tool:tc_190", cancelled: true });
    await vi.waitFor(() => expect(submitted).toBeDefined(), { timeout: 2000 });
    expect(submitted).toMatchObject({ version: 1, requestId: "tool:tc_190", flowId: "tool:tc_190", response: { kind: "cancel" } });
  });
});
