/**
 * Security fix 2026-08 + PR #24/#25 review follow-ups — unit tests for
 * inner-envelope signatures (transport/inner_sig.ts) and the PlainPeerChannel
 * dual-sign / verification policy wiring.
 *
 * Review findings covered:
 *   #24-1 replay — v2 timestamp window + policy-level id dedup
 *   #24-2 cross-peer injection — v2 recipient binding
 *   #24-4 ratchet race — flip on sig-present, synchronously
 *   #25-1 dual-sign interop — v1 `sig` kept for legacy recipients; v2
 *        preferred; downgrade strip (sig2 removed) drops after v2 ratchet
 *   #25-3 reconnect replay — dedup lives with the policy, not the channel
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { EventEmitter } from "node:events";
import { generateEd25519Keypair } from "../pairing/crypto.js";
import {
  DOMAIN_PREFIX,
  DOMAIN_PREFIX_V2,
  MAX_AGE_MS,
  signInnerCt,
  signInnerCtV2,
  verifyInnerDual,
  verifyInnerSig,
  verifyInnerSigV2,
} from "../transport/inner_sig.js";
import {
  NO_REPLY_MS,
  PlainPeerChannel,
  awaitingPeerCount,
  clearAllAwaiting,
  clearAwaitingForPeer,
  formatFrameEvent,
  type FrameTraceEvent,
} from "../transport/peer_channel.js";
import type { ClientMessage, ServerMessage } from "../protocol/types.js";

class MockRelay extends EventEmitter {
  send = vi.fn();
}

const ownerKp = generateEd25519Keypair(); // the app/owner (sender)
const piAKp = generateEd25519Keypair(); // this Pi (recipient)
const piBKp = generateEd25519Keypair(); // a DIFFERENT Pi of the same owner
const ownerPk = Buffer.from(ownerKp.publicKey).toString("base64");
const piAId = Buffer.from(piAKp.publicKey).toString("base64");
const piBId = Buffer.from(piBKp.publicKey).toString("base64");

const NOW = 1_739_577_600_000;

function ctOf(inner: object): string {
  return Buffer.from(JSON.stringify(inner)).toString("base64");
}

/** Dual-signed frame from the owner (what a new app/Pi sends). */
function dualFrame(from: string, inner: object, dest: string, ts = NOW): string {
  const ct = ctOf(inner);
  return JSON.stringify({
    peer: from,
    ct,
    sig: signInnerCt(ownerKp.secretKey, ct),
    sig2: signInnerCtV2(ownerKp.secretKey, dest, ts, ct),
    ts,
  });
}

/** v1-only frame (legacy sender, or a relay that STRIPPED sig2+ts). */
function v1Frame(from: string, inner: object): string {
  const ct = ctOf(inner);
  return JSON.stringify({ peer: from, ct, sig: signInnerCt(ownerKp.secretKey, ct) });
}

function unsignedFrame(from: string, inner: object): string {
  return JSON.stringify({ peer: from, ct: ctOf(inner) });
}

/** Policy factory matching the InnerSigPolicy interface. */
function makePolicy(opts: { ownPeerId?: string } = {}) {
  const ratchet = new Set<string>();
  const v2 = new Set<string>();
  const seen = new Set<string>();
  return {
    keypair: piAKp,
    ownPeerId: opts.ownPeerId ?? piAId,
    now: () => NOW,
    requiresSignature: (p: string) => ratchet.has(p),
    peerV2: (p: string) => v2.has(p),
    seenId: (_p: string, id: string) => {
      if (seen.has(id)) return true;
      seen.add(id);
      return false;
    },
    onSignaturePresent: (p: string) => ratchet.add(p),
    onV2Verified: (p: string) => v2.add(p),
    onSignatureVerified: vi.fn(),
    // expose internals for assertions
    _ratchet: ratchet,
    _v2: v2,
  };
}

function makeChannel(policy?: ReturnType<typeof makePolicy>) {
  const relay = new MockRelay();
  const got: ClientMessage[] = [];
  const channel = new PlainPeerChannel(
    relay as never,
    ownerPk,
    "main",
    (m) => got.push(m),
    undefined,
    policy ?? undefined,
  );
  return { relay, got, channel };
}

describe("inner_sig helpers (v1/v2 + dual)", () => {
  test("v2 sign → verify round-trips for the intended recipient", () => {
    const ct = ctOf({ type: "pong", id: "x" });
    const sig = signInnerCtV2(ownerKp.secretKey, piAId, NOW, ct);
    expect(verifyInnerSigV2(ownerPk, piAId, NOW, ct, sig, NOW)).toEqual({
      ok: true,
      version: 2,
    });
  });

  test("#24-2 cross-peer: a frame signed for Pi A does NOT verify on Pi B", () => {
    const ct = ctOf({ type: "user_message", id: "u1", text: "rm -rf" });
    const sigForA = signInnerCtV2(ownerKp.secretKey, piAId, NOW, ct);
    expect(verifyInnerSigV2(ownerPk, piBId, NOW, ct, sigForA, NOW)).toEqual({
      ok: false,
      reason: "mismatch",
    });
  });

  test("#24-1 replay: stale timestamp is rejected; window edge passes", () => {
    const ct = ctOf({ type: "user_message", id: "u2" });
    const old = NOW - MAX_AGE_MS - 1_000;
    const sigOld = signInnerCtV2(ownerKp.secretKey, piAId, old, ct);
    expect(verifyInnerSigV2(ownerPk, piAId, old, ct, sigOld, NOW)).toEqual({
      ok: false,
      reason: "stale",
    });
    const edge = NOW - MAX_AGE_MS + 1_000;
    const sigEdge = signInnerCtV2(ownerKp.secretKey, piAId, edge, ct);
    expect(verifyInnerSigV2(ownerPk, piAId, edge, ct, sigEdge, NOW)).toEqual({
      ok: true,
      version: 2,
    });
  });

  test("verifyInnerDual prefers sig2 strictly; no v1 fallback when sig2 present", () => {
    const ct = ctOf({ type: "pong", id: "p" });
    const v1 = signInnerCt(ownerKp.secretKey, ct);
    // Valid v1 + GARBAGE sig2 → drop (tampered pair), never v1 fallback.
    expect(
      verifyInnerDual(ownerPk, piAId, ct, v1, "garbage!!", NOW, NOW).ok,
    ).toBe(false);
    // Valid v1 alone → legacy transition.
    expect(verifyInnerDual(ownerPk, piAId, ct, v1, undefined, undefined, NOW)).toEqual({
      ok: true,
      version: 1,
    });
    // No sigs at all.
    expect(
      verifyInnerDual(ownerPk, piAId, ct, undefined, undefined, undefined, NOW),
    ).toEqual({ ok: false, reason: "no_signature" });
    // Domain strings pinned (wire stability).
    expect(DOMAIN_PREFIX).toBe("piper/inner/v1\n");
    expect(DOMAIN_PREFIX_V2).toBe("piper/inner/v2\n");
  });

  test("v1 still verifies standalone (transition)", () => {
    const ct = ctOf({ type: "pong", id: "p" });
    const sig = signInnerCt(ownerKp.secretKey, ct);
    expect(verifyInnerSig(ownerPk, ct, sig)).toEqual({ ok: true, version: 1 });
    const other = ctOf({ type: "pong", id: "q" });
    expect(verifyInnerSig(ownerPk, other, sig)).toEqual({ ok: false, reason: "mismatch" });
  });

  test("bad pubkey / bad sig b64 rejected, never thrown", () => {
    const ct = ctOf({ type: "a" });
    const sig = signInnerCtV2(ownerKp.secretKey, piAId, NOW, ct);
    expect(verifyInnerSigV2("not-a-key!", piAId, NOW, ct, sig, NOW)).toEqual({
      ok: false,
      reason: "bad_pubkey",
    });
    expect(verifyInnerSigV2(ownerPk, piAId, NOW, ct, "short", NOW)).toEqual({
      ok: false,
      reason: "bad_sig_b64",
    });
  });
});

describe("PlainPeerChannel + InnerSigPolicy (dual-sign)", () => {
  test("#25-1 outbound frames carry BOTH sigs — legacy recipients keep verifying", () => {
    const { relay, channel } = makeChannel(makePolicy());
    channel.send({ type: "pong", in_reply_to: "q" } as ServerMessage);
    const outer = JSON.parse(relay.send.mock.calls[0]![0] as string) as {
      ct: string; sig: string; sig2: string; ts: number;
    };
    expect(typeof outer.ts).toBe("number");
    // v1 sig verifies as v1 (app 1.3.0 path).
    expect(verifyInnerSig(
      Buffer.from(piAKp.publicKey).toString("base64"),
      outer.ct,
      outer.sig,
    )).toEqual({ ok: true, version: 1 });
    // v2 sig verifies for the REMOTE peer as recipient.
    expect(verifyInnerSigV2(
      Buffer.from(piAKp.publicKey).toString("base64"),
      ownerPk,
      outer.ts,
      outer.ct,
      outer.sig2,
      NOW,
    )).toEqual({ ok: true, version: 2 });
  });

  test("valid dual frame delivers, ratchets, and marks the peer v2", () => {
    const policy = makePolicy();
    const { relay, got } = makeChannel(policy);
    relay.emit("message", dualFrame(ownerPk, { type: "session_sync", id: "s1" }, piAId));
    expect(got).toHaveLength(1);
    expect(policy.onSignatureVerified).toHaveBeenCalledWith(ownerPk);
    expect(policy._v2.has(ownerPk)).toBe(true);
  });

  test("#24-2 cross-peer redirect is dropped: dual frame signed for Pi B at Pi A", () => {
    const policy = makePolicy();
    const { relay, got } = makeChannel(policy);
    relay.emit("message", dualFrame(ownerPk, { type: "user_message", id: "x1" }, piBId));
    expect(got).toHaveLength(0);
    expect(policy.onSignatureVerified).not.toHaveBeenCalled();
  });

  test("#24-1 replay: identical dual frame twice → second dropped (policy dedup)", () => {
    const { relay, got } = makeChannel(makePolicy());
    const frame = dualFrame(ownerPk, { type: "cancel", id: "same-id" }, piAId);
    relay.emit("message", frame);
    relay.emit("message", frame); // replayed verbatim by the relay
    expect(got).toHaveLength(1);
  });

  // Plan/189 (M6): the app repeats an attachment under the SAME id when the
  // user sends it again after a lost echo. The dedupe here used to eat the
  // retry, so no echo ever came back and the phone could not confirm it.
  // The router owns repeats of a `user_message` now: it echoes a known id
  // again and does not hand it to the SDK twice.
  test("plan/189 M6: a user_message sent again under its id reaches the router", () => {
    const { relay, got } = makeChannel(makePolicy());
    const frame = dualFrame(ownerPk, { type: "user_message", id: "send-again" }, piAId);
    relay.emit("message", frame);
    relay.emit("message", frame); // the phone's "send again"
    expect(got).toHaveLength(2);
    expect(got.map((m) => (m as { type: string }).type)).toEqual(["user_message", "user_message"]);
  });

  // Regression (2026-08-22, ask_user stuck sheet): the app RETRIES an
  // `extension_ui_response` with the SAME id (the pi-ask flowId) after a
  // rejected answer. The policy-level seen-id LRU ate the retry, so the
  // bridge never saw it and the phone stayed stuck with no feedback.
  // Responses are idempotent at the pi-ask level and bypass the dedupe.
  test("extension_ui_response retry with the same id is DELIVERED twice", () => {
    const { relay, got } = makeChannel(makePolicy());
    const resp = (id: string) =>
      dualFrame(
        ownerPk,
        { type: "extension_ui_response", id, ask: { flow_id: id, kind: "answer", mode: "submit", answers: {} } },
        piAId,
      );
    relay.emit("message", resp("tool:tc_9"));
    relay.emit("message", resp("tool:tc_9")); // user retry — must deliver
    expect(got).toHaveLength(2);
    expect(got[0]?.type).toBe("extension_ui_response");
    expect(got[1]?.type).toBe("extension_ui_response");
    // Streaming state keeps full dedupe (same id, different type → dropped).
    const echo = dualFrame(ownerPk, { type: "cancel", id: "tool:tc_9" }, piAId);
    relay.emit("message", echo);
    relay.emit("message", echo);
    expect(got).toHaveLength(3);
  });

  test("#25-3 reconnect replay: dedup survives channel re-creation (policy-level)", () => {
    const policy = makePolicy();
    const first = makeChannel(policy);
    first.relay.emit("message", dualFrame(ownerPk, { type: "cancel", id: "reconnect-1" }, piAId));
    expect(first.got).toHaveLength(1);
    // Reconnect: a FRESH channel with the SAME policy receives the replay.
    const second = makeChannel(policy);
    second.relay.emit("message", dualFrame(ownerPk, { type: "cancel", id: "reconnect-1" }, piAId));
    expect(second.got).toHaveLength(0);
  });

  test("#25-3 deliverVerified routes through the same dedup pipeline", () => {
    const policy = makePolicy();
    const { got, channel } = makeChannel(policy);
    const ct = ctOf({ type: "cancel", id: "dv-1" });
    channel.deliverVerified(ct);
    expect(got).toHaveLength(1);
    channel.deliverVerified(ct); // reconnect-path replay of the same ct
    expect(got).toHaveLength(1);
  });

  test("#24-1 replay: stale dual frame dropped even with a fresh id", () => {
    const { relay, got } = makeChannel(makePolicy());
    const old = NOW - MAX_AGE_MS - 60_000;
    relay.emit("message", dualFrame(ownerPk, { type: "user_message", id: "fresh-id" }, piAId, old));
    expect(got).toHaveLength(0);
  });

  test("v1-only frame accepted pre-v2 (transition), flips unsigned-drop ratchet", () => {
    const policy = makePolicy();
    const { relay, got } = makeChannel(policy);
    relay.emit("message", v1Frame(ownerPk, { type: "session_sync", id: "legacy-1" }));
    expect(got).toHaveLength(1); // legacy sender — v1 path
    expect(policy.onSignatureVerified).not.toHaveBeenCalled(); // no persist on v1
    expect(policy._ratchet.has(ownerPk)).toBe(true); // unsigned-drop flipped
    // ...and unsigned frames from the same peer now drop.
    relay.emit("message", unsignedFrame(ownerPk, { type: "user_message", id: "legacy-2" }));
    expect(got).toHaveLength(1);
  });

  test("#25-1 downgrade strip: v1-only from a v2-ratcheted peer is dropped", () => {
    const policy = makePolicy();
    const { relay, got } = makeChannel(policy);
    // Peer demonstrates v2...
    relay.emit("message", dualFrame(ownerPk, { type: "session_sync", id: "v2-1" }, piAId));
    expect(got).toHaveLength(1);
    // ...then the relay strips sig2+ts from subsequent frames — drop.
    relay.emit("message", v1Frame(ownerPk, { type: "user_message", id: "stripped-1" }));
    expect(got).toHaveLength(1);
  });

  test("invalid v2 (garbage sig2) is dropped with NO v1 fallback", () => {
    const { relay, got } = makeChannel(makePolicy());
    const ct = ctOf({ type: "user_message", id: "u9" });
    relay.emit("message", JSON.stringify({
      peer: ownerPk,
      ct,
      sig: signInnerCt(ownerKp.secretKey, ct),
      sig2: "Z2FyYmFnZQ==", // valid b64, wrong bytes
      ts: NOW,
    }));
    expect(got).toHaveLength(0);
  });

  test("#24-4 race: unsigned frame right after a valid dual frame is dropped (sync flip)", () => {
    const { relay, got } = makeChannel(makePolicy());
    relay.emit("message", dualFrame(ownerPk, { type: "session_sync", id: "r1" }, piAId));
    relay.emit("message", unsignedFrame(ownerPk, { type: "user_message", id: "r2" }));
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ type: "session_sync" });
  });

  test("no policy = legacy wire format (unsigned out, unsigned in)", () => {
    const { relay, got, channel } = makeChannel(undefined);
    relay.emit("message", unsignedFrame(ownerPk, { type: "session_sync", id: "n1" }));
    expect(got).toHaveLength(1);
    channel.send({ type: "pong", in_reply_to: "q" } as ServerMessage);
    const outer = JSON.parse((relay.send.mock.calls[0]![0] as string)) as Record<string, unknown>;
    expect("sig" in outer).toBe(false);
    expect("sig2" in outer).toBe(false);
    expect("ts" in outer).toBe(false);
  });
});

/** Issue #144 — channel with an ingress/egress trace that collects events. */
function makeTracedChannel(policy?: ReturnType<typeof makePolicy>) {
  const relay = new MockRelay();
  const got: ClientMessage[] = [];
  const events: FrameTraceEvent[] = [];
  const channel = new PlainPeerChannel(
    relay as never,
    ownerPk,
    "main",
    (m) => got.push(m),
    undefined,
    policy ?? undefined,
    (e) => events.push(e),
  );
  return { relay, got, events, channel };
}

// Issue #144 — the device daemon sat "dark" (registered, alive, idle) while
// the app's requests went unanswered, and nothing on the phone said whether
// a request arrived, was dropped before a handler, was answered, or got no
// reply. Every one of those outcomes must leave a named line.
describe("PlainPeerChannel frame trace (issue #144)", () => {
  beforeEach(() => {
    clearAllAwaiting();
    vi.useFakeTimers();
  });
  afterEach(() => {
    clearAllAwaiting();
    vi.useRealTimers();
  });

  test("a request that is answered leaves `in` then `reply`, with nothing awaited", () => {
    const { relay, events, channel } = makeTracedChannel(makePolicy());
    const bytes = ctOf({ type: "ping", id: "p-1" }).length;
    relay.emit("message", dualFrame(ownerPk, { type: "ping", id: "p-1" }, piAId));
    expect(events).toEqual([{ kind: "in", type: "ping", id: "p-1", bytes }]);
    vi.advanceTimersByTime(7);
    channel.send({ type: "pong", in_reply_to: "p-1" } as ServerMessage);
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({
      kind: "reply",
      type: "ping",
      id: "p-1",
      reply: "pong",
      sent: true,
      ms: 7,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  test("an unanswered request is named after the window, not before", () => {
    const { relay, events } = makeTracedChannel(makePolicy());
    relay.emit("message", dualFrame(ownerPk, { type: "open_terminal_request", id: "act_1" }, piAId));
    expect(events.map((e) => e.kind)).toEqual(["in"]);
    vi.advanceTimersByTime(NO_REPLY_MS - 1);
    expect(events.map((e) => e.kind)).toEqual(["in"]);
    vi.advanceTimersByTime(1);
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({
      kind: "no-reply",
      type: "open_terminal_request",
      id: "act_1",
      ms: NO_REPLY_MS,
    });
  });

  test("a reply the relay cannot take is reported as not sent", () => {
    const { relay, events, channel } = makeTracedChannel(makePolicy());
    relay.emit("message", dualFrame(ownerPk, { type: "ping", id: "p-2" }, piAId));
    relay.send.mockImplementation(() => {
      throw new Error("relay: not connected");
    });
    channel.send({ type: "pong", in_reply_to: "p-2" } as ServerMessage);
    expect(events.at(-1)).toMatchObject({ kind: "reply", id: "p-2", sent: false });
    // Still handed off exactly once, and no longer awaited.
    expect(vi.getTimerCount()).toBe(0);
  });

  test("only requests whose answer carries in_reply_to are awaited", () => {
    const { relay, events } = makeTracedChannel(makePolicy());
    // A user message is answered by a stream, a queued item by a state push,
    // a UI response by nothing: arrival only, no timer. So is any request
    // type that is not on the list: a new one must never yield a false
    // `no-reply` until someone adds it deliberately.
    const arrivalOnly = [
      "user_message",
      "queued_message_set",
      "extension_ui_response",
      "future_request",
      "pair_request",
      "approve_tool",
    ];
    for (const [i, type] of arrivalOnly.entries()) {
      relay.emit("message", dualFrame(ownerPk, { type, id: `n-${i}`, text: "x" }, piAId));
    }
    expect(events.filter((e) => e.kind === "in")).toHaveLength(arrivalOnly.length);
    expect(vi.getTimerCount()).toBe(0);
    // Every `*_request` and the named control frames are.
    for (const [i, type] of ["ping", "session_sync", "daemon_control", "agent_file_fetch", "start_session_request"].entries()) {
      relay.emit("message", dualFrame(ownerPk, { type, id: `r-${i}`, file_id: "f" }, piAId));
    }
    expect(vi.getTimerCount()).toBe(5);
  });

  test("every silent drop before a handler is named with its reason", () => {
    const { relay, events, channel } = makeTracedChannel(makePolicy());
    const kinds = () => events.map((e) => (e.kind === "drop" ? `${e.kind}:${e.reason}:${e.detail ?? ""}` : e.kind));

    // Stale timestamp → the signature policy, with the verdict's reason.
    const stale = NOW - MAX_AGE_MS - 60_000;
    relay.emit("message", dualFrame(ownerPk, { type: "ping", id: "stale" }, piAId, stale));
    // Signed for another Pi of the same owner.
    relay.emit("message", dualFrame(ownerPk, { type: "ping", id: "cross" }, piBId));
    expect(kinds()).toEqual(["drop:policy:stale", "drop:policy:mismatch"]);

    // A valid frame, then its verbatim replay: `in`, then `drop:replay` with
    // type and id — the plaintext could be read at that point.
    const ok = dualFrame(ownerPk, { type: "ping", id: "same" }, piAId);
    relay.emit("message", ok);
    relay.emit("message", ok);
    expect(kinds().slice(2)).toEqual(["in", "drop:replay:"]);
    expect(events.at(-1)).toMatchObject({ type: "ping", id: "same" });

    // The peer proved v2; a v1-only frame from it is a stripped frame.
    relay.emit("message", v1Frame(ownerPk, { type: "ping", id: "stripped" }));
    expect(kinds().at(-1)).toBe("drop:downgrade:");

    // Unsigned, now that the signing ratchet is on.
    relay.emit("message", unsignedFrame(ownerPk, { type: "ping", id: "bare" }));
    expect(kinds().at(-1)).toBe("drop:unsigned:");

    // Not JSON, and JSON without a type.
    channel.deliverVerified(Buffer.from("not json").toString("base64"));
    channel.deliverVerified(ctOf({ nope: 1 }));
    expect(kinds().slice(-2)).toEqual(["drop:undecodable:not-json", "drop:undecodable:no-type"]);
    expect(events.at(-1)).toMatchObject({ bytes: ctOf({ nope: 1 }).length });
  });

  test("frames for another peer and relay control lines leave no event", () => {
    const { relay, events } = makeTracedChannel(makePolicy());
    relay.emit("message", JSON.stringify({ type: "ping", id: "srv-1" })); // relay keepalive
    relay.emit("message", JSON.stringify({ peer: piBId, ct: ctOf({ type: "ping", id: "x" }) }));
    relay.emit("message", "not json at all");
    expect(events).toEqual([]);
  });

  test("without a trace nothing is recorded, timed or allocated", () => {
    const { relay, got } = makeChannel(makePolicy());
    relay.emit("message", dualFrame(ownerPk, { type: "open_terminal_request", id: "act_9" }, piAId));
    expect(got).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("a throwing trace never breaks delivery or the reply", () => {
    const relay = new MockRelay();
    const got: ClientMessage[] = [];
    const channel = new PlainPeerChannel(
      relay as never,
      ownerPk,
      "main",
      (m) => got.push(m),
      undefined,
      makePolicy(),
      () => {
        throw new Error("log disk full");
      },
    );
    relay.emit("message", dualFrame(ownerPk, { type: "ping", id: "p-3" }, piAId));
    expect(got).toHaveLength(1);
    channel.send({ type: "pong", in_reply_to: "p-3" } as ServerMessage);
    expect(relay.send).toHaveBeenCalledTimes(1);
  });

  test("the awaited set is bounded: the oldest request is forgotten without a line", () => {
    const { relay, events } = makeTracedChannel(makePolicy());
    for (let i = 0; i < 513; i++) {
      relay.emit("message", dualFrame(ownerPk, { type: "ping", id: `flood-${i}` }, piAId));
    }
    vi.advanceTimersByTime(NO_REPLY_MS);
    const unanswered = events.filter((e) => e.kind === "no-reply");
    expect(unanswered).toHaveLength(512);
    expect(unanswered.some((e) => e.kind === "no-reply" && e.id === "flood-0")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  // Review of this PR: the host replaces the channel when the relay
  // reconnects. A reply to a request that arrived on the old channel may leave
  // through the new one; per-channel state would report it as "no reply".
  test("awaited requests belong to the PEER: a reply through a newer channel still settles them", () => {
    const policy = makePolicy();
    const older = makeTracedChannel(policy);
    const newer = makeTracedChannel(policy);
    older.relay.emit("message", dualFrame(ownerPk, { type: "open_terminal_request", id: "across" }, piAId));
    older.channel.detach(); // the host swapped the channel
    vi.advanceTimersByTime(12);

    newer.channel.send({ type: "open_terminal_result", in_reply_to: "across", ok: true } as ServerMessage);

    expect(newer.events).toEqual([
      {
        kind: "reply",
        type: "open_terminal_request",
        id: "across",
        reply: "open_terminal_result",
        sent: true,
        ms: 12,
      },
    ]);
    vi.advanceTimersByTime(NO_REPLY_MS);
    expect([...older.events, ...newer.events].filter((e) => e.kind === "no-reply")).toEqual([]);
  });

  test("a different peer's reply with the same id settles nothing", () => {
    const { relay, events, channel } = makeTracedChannel(makePolicy());
    relay.emit("message", dualFrame(ownerPk, { type: "ping", id: "same-id" }, piAId));
    // A channel to ANOTHER peer (a different remote id) sends a reply with
    // the same id: not ours to settle.
    const strangerEvents: FrameTraceEvent[] = [];
    const stranger = new PlainPeerChannel(
      new MockRelay() as never,
      piBId,
      "main",
      () => undefined,
      undefined,
      makePolicy(),
      (e) => strangerEvents.push(e),
    );
    stranger.send({ type: "pong", in_reply_to: "same-id" } as ServerMessage);
    expect(strangerEvents).toEqual([]);

    channel.send({ type: "pong", in_reply_to: "same-id" } as ServerMessage);
    expect(events.map((e) => e.kind)).toEqual(["in", "reply"]);
  });

  // Review of this PR: the router drops a frame when no Pi is bound. Logging
  // that from the router left the request awaited, and a false `no-reply`
  // followed a minute later.
  test("noteDrop ends the wait and logs a router drop; no `no-reply` follows", () => {
    const { relay, events, channel } = makeTracedChannel(makePolicy());
    relay.emit("message", dualFrame(ownerPk, { type: "git_status_request", id: "act_r" }, piAId));
    expect(vi.getTimerCount()).toBe(1);

    channel.noteDrop("act_r", "no-pi-bound");

    expect(events).toEqual([
      { kind: "in", type: "git_status_request", id: "act_r", bytes: ctOf({ type: "git_status_request", id: "act_r" }).length },
      { kind: "drop", reason: "router", detail: "no-pi-bound", type: "git_status_request", id: "act_r" },
    ]);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(NO_REPLY_MS);
    expect(events.filter((e) => e.kind === "no-reply")).toEqual([]);
    // Twice for one id, an unknown id, or no id: no-op.
    channel.noteDrop("act_r", "again");
    channel.noteDrop("never-arrived", "x");
    channel.noteDrop(undefined, "x");
    expect(events).toHaveLength(2);
  });

  test("noteDrop without a trace is a no-op", () => {
    const { relay, channel } = makeChannel(makePolicy());
    relay.emit("message", dualFrame(ownerPk, { type: "ping", id: "p-quiet" }, piAId));
    expect(() => channel.noteDrop("p-quiet", "no-pi-bound")).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("formatFrameEvent pins the event names the docs grep for", () => {
    // One request, followed by its id across the log.
    expect(formatFrameEvent({ kind: "in", type: "open_terminal_request", id: "act_1", bytes: 410 }, "5f3c9a10"))
      .toEqual({
        event: "frame-in",
        detail: "type=open_terminal_request id=act_1 from=5f3c9a10 bytes=410",
      });
    expect(formatFrameEvent({ kind: "drop", reason: "policy", detail: "stale", bytes: 410 }, "5f3c9a10"))
      .toEqual({ event: "frame-drop", detail: "reason=policy (stale) from=5f3c9a10 bytes=410" });
    expect(formatFrameEvent({ kind: "drop", reason: "replay", type: "ping", id: "act_1", bytes: 410 }, "5f3c9a10"))
      .toEqual({
        event: "frame-drop",
        detail: "reason=replay type=ping id=act_1 from=5f3c9a10 bytes=410",
      });
    // A router drop has the id but no longer the frame: no size.
    expect(formatFrameEvent({ kind: "drop", reason: "router", detail: "no-pi-bound", type: "ping", id: "act_1" }, "5f3c9a10"))
      .toEqual({ event: "frame-drop", detail: "reason=router (no-pi-bound) type=ping id=act_1 from=5f3c9a10" });
    expect(
      formatFrameEvent({ kind: "reply", type: "open_terminal_request", id: "act_1", reply: "open_terminal_result", sent: true, ms: 812 }, "5f3c9a10"),
    ).toEqual({
      event: "frame-reply",
      detail: "type=open_terminal_request id=act_1 as=open_terminal_result to=5f3c9a10 sent ms=812",
    });
    expect(
      formatFrameEvent({ kind: "reply", type: "ping", id: "act_1", reply: "pong", sent: false, ms: 3 }, "5f3c9a10").detail,
    ).toBe("type=ping id=act_1 as=pong to=5f3c9a10 UNSENT relay-down ms=3");
    expect(formatFrameEvent({ kind: "no-reply", type: "start_session_request", id: "act_2", ms: NO_REPLY_MS }, "5f3c9a10"))
      .toEqual({
        event: "frame-no-reply",
        detail: `type=start_session_request id=act_2 from=5f3c9a10 ms=${NO_REPLY_MS}`,
      });
    // A frame without an id still reads cleanly.
    expect(formatFrameEvent({ kind: "in", type: "user_input", bytes: 12 }, "5f3c9a10").detail)
      .toBe("type=user_input from=5f3c9a10 bytes=12");
  });

  // Review L1: read-only lookups must not insert empty maps, and settling
  // the last awaited request of a peer must delete the outer peer key.
  test("L1: read-only noteDrop/send leave no map entry; last reply removes peer key", () => {
    const { relay, channel } = makeTracedChannel(makePolicy());
    expect(awaitingPeerCount()).toBe(0);

    channel.noteDrop("missing-id", "no-pi-bound");
    channel.send({ type: "pong", in_reply_to: "missing-id" } as ServerMessage);
    expect(awaitingPeerCount()).toBe(0);

    relay.emit("message", dualFrame(ownerKp.publicKey.toString("base64"), { type: "ping", id: "p-last" }, piAId));
    expect(awaitingPeerCount()).toBe(1);
    channel.send({ type: "pong", in_reply_to: "p-last" } as ServerMessage);
    expect(awaitingPeerCount()).toBe(0);
  });

  // Review L2: permanent teardown (detach({ clearAwaiting: true }) /
  // clearAwaitingForPeer) drops pending timers; plain detach() keeps them.
  test("L2: detach({ clearAwaiting: true }) drops pending waits; plain detach() preserves them", () => {
    const { relay, events, channel } = makeTracedChannel(makePolicy());
    relay.emit("message", dualFrame(ownerKp.publicKey.toString("base64"), { type: "ping", id: "p-keep" }, piAId));
    expect(vi.getTimerCount()).toBe(1);

    channel.detach();
    expect(awaitingPeerCount()).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    channel.detach({ clearAwaiting: true });
    expect(awaitingPeerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(NO_REPLY_MS);
    expect(events.filter((e) => e.kind === "no-reply")).toEqual([]);

    // clearAwaitingForPeer also clears directly by peer id.
    const { relay: relay2, events: events2 } = makeTracedChannel(makePolicy());
    relay2.emit("message", dualFrame(ownerKp.publicKey.toString("base64"), { type: "ping", id: "p-clear" }, piAId));
    expect(awaitingPeerCount()).toBe(1);
    clearAwaitingForPeer(ownerKp.publicKey.toString("base64"));
    expect(awaitingPeerCount()).toBe(0);
    vi.advanceTimersByTime(NO_REPLY_MS);
    expect(events2.filter((e) => e.kind === "no-reply")).toEqual([]);
  });
});
