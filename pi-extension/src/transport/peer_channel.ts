import type { ClientMessage, ServerMessage } from "../protocol/types.js";
import { signInnerCt, signInnerCtV2, verifyInnerDual } from "./inner_sig.js";
import type { Ed25519Keypair } from "../pairing/crypto.js";
import type { RelayClient } from "./relay_client.js";

/** Sink for ServerMessage outbound to the remote app. */
export interface PeerChannel {
  send(msg: ServerMessage): void;
}

/**
 * Outer envelope shape forwarded by the relay.
 * { "peer": "<sender_peer_id>", "room"?: "<room_id>", "ct": "<base64 JSON inner>",
 *   "sig"?: "<base64 sig>", "ts"?: <epoch-ms number> }
 *
 * Post rollback (plano 06): `ct` is base64(JSON.stringify(inner)) — no cipher,
 * no MAC. Relay continues opaque (never JSON.parses ct).
 *
 * Security fix 2026-08: `sig` is the SENDER's Ed25519 signature (see
 * ./inner_sig.ts — v2 binds the RECIPIENT pubkey + a timestamp) — end-to-end
 * sender authenticity the relay cannot forge and cannot redirect to another
 * Pi of the same owner. The relay forwards `sig`/`ts` verbatim (never strips
 * them). Recipients drop frames whose signature is present-but-invalid,
 * stale (outside the freshness window), bound to a different recipient, or —
 * once the peer's `signing` ratchet is on in peers.json — unsigned.
 *
 * `room` (plano 17): identifies which Pi room sent the envelope. Lets the
 * relay multiplex N peers with the same Ed25519 pubkey but distinct cwds.
 * Optional for backward-compat with single-room relays.
 */
interface OuterEnvelope {
  peer: string;
  room?: string;
  ct: string;
  /** v1 signature — sender-bound. Kept on every new-sender frame so legacy
   *  recipients (app 1.3.0 / pre-#25 Pis) still verify (PR #25 review #1). */
  sig?: string;
  /** v2 signature — dest-bound + ts-windowed. Preferred by new recipients. */
  sig2?: string;
  /** Sender epoch-ms covered by `sig2` (v2). Forwarded verbatim like the sigs. */
  ts?: number;
}

/** Inbound signature policy — injected by the host (index.ts). */
export interface InnerSigPolicy {
  /** This Pi's keypair — signs every outbound frame. */
  keypair: Ed25519Keypair;
  /** This Pi's own relay peer id (canonical standard-base64 of its public
   *  key) — the `dest` binding for inbound v2 verification. */
  ownPeerId: string;
  /** Testable clock (epoch ms) for the v2 freshness window. */
  now: () => number;
  /** True when the peer's `signing` ratchet is on → unsigned frames drop.
   *  SYNC against an in-memory cache — delivery must stay synchronous so
   *  handlers can reply within the same tick (tests + app latency). */
  requiresSignature: (peerId: string) => boolean;
  /** True when this peer has DEMONSTRATED v2 (a verified `sig2`). v1-only
   *  frames from such a peer are a downgrade strip → drop (review #1). */
  peerV2: (peerId: string) => boolean;
  /** Cross-channel replay dedup (review #3 on #25): the seen-id LRU lives
   *  with the policy — it must survive channel re-creation on reconnect.
 *  Returns true when `id` was already delivered for this peer. */
  seenId: (peerId: string, id: string) => boolean;
  /** Called when ANY signature is present (before verification) — flips the
   *  unsigned-drop ratchet synchronously so a following unsigned frame can
   *  never slip through the async gap (review #4 on #24). */
  onSignaturePresent: (peerId: string) => void;
  /** Called when a VALID v2 signature is verified — flips the persistence
   *  ratchet (peers.json best-effort; idempotent). */
  onSignatureVerified: (peerId: string) => void;
  /** Called when a VALID v2 signature is verified — marks the peer v2-capable
   *  (in-memory is enough; a restart just re-learns on the next frame). */
  onV2Verified: (peerId: string) => void;
}

/** Why a frame addressed to us was discarded before any handler ran. */
export type FrameDropReason =
  /** The signature check failed: `detail` is the verdict's reason
   *  (`stale`, `mismatch`, `bad_sig_b64`, ...). */
  | "policy"
  /** `sig` only, from a peer that already proved v2: a stripped frame. */
  | "downgrade"
  /** No signature at all from a peer whose signing ratchet is on. */
  | "unsigned"
  /** Not base64, not JSON, or no `type` (`detail` says which). */
  | "undecodable"
  /** This id was already delivered for this peer. */
  | "replay"
  /** The host's router dropped it after arrival, before any handler ran
   *  (`detail` says why, e.g. `no-pi-bound`). */
  | "router";

/**
 * Issue #144 — what happened to a client frame on this channel. The device
 * daemon could sit "dark": registered at the relay, alive and idle, while
 * the app's requests went unanswered for hours. Nothing on the phone said
 * whether a request ever arrived, was dropped before a handler, was answered
 * but could not send, or simply got no reply. These events narrate that path.
 *
 * They carry routing facts only (type, id, size) — never message content.
 */
export type FrameTraceEvent =
  /** A frame from the peer reached the handlers. */
  | { kind: "in"; type: string; id?: string; bytes: number }
  /** Discarded before any handler. `type`/`id` are present only when the
   *  plaintext could be read (replay, undecodable after parse). */
  | {
      kind: "drop";
      reason: FrameDropReason;
      detail?: string;
      type?: string;
      id?: string;
      /** Frame size; absent for a `router` drop, where the frame itself is
       *  no longer at hand. */
      bytes?: number;
    }
  /** The reply to an awaited request left for the relay: handed over, or
   *  not (`sent: false`, the relay socket was down). `ms` counts from the
   *  request's arrival. */
  | { kind: "reply"; type: string; id: string; reply: string; sent: boolean; ms: number }
  /** An awaited request got no reply, through any channel of its peer,
   *  within [NO_REPLY_MS]. */
  | { kind: "no-reply"; type: string; id: string; ms: number };

/** Sink for [FrameTraceEvent]s. Injected by the host; absent in tests that
 * do not look at frames (and then nothing is recorded, timed or allocated). */
export type FrameTrace = (event: FrameTraceEvent) => void;

/** How long an awaited request may stay unanswered before the trace says so.
 *  Past every app action timeout (15 s by default, 30 s for the terminal
 *  launches), so the line means "the app has given up", not "still busy". */
export const NO_REPLY_MS = 60_000;

/** Cap on requests awaited at once, per peer: a flood of unanswered requests
 *  must not grow the map (or hold timers) without bound. */
const MAX_AWAITING = 512;

/**
 * Client frames whose answer comes back with `in_reply_to`, so a missing
 * reply means something. An explicit list, on purpose: everything else that
 * carries an id is traced on arrival only (a `user_message` is answered by a
 * stream, a queued item by a state push, an `extension_ui_response` and a
 * retired `approve_tool` by nothing), and a new request type that is not
 * listed here never produces a false `no-reply`. `pair_request` on a paired
 * channel is ignored by design.
 */
const REPLY_BEARING: ReadonlySet<string> = new Set([
  "ping",
  "session_sync",
  "cancel",
  "session_new",
  "session_shutdown",
  "session_compact",
  "model_set",
  "thinking_set",
  "list_models",
  "daemon_control",
  "agent_file_fetch",
  "git_status_request",
  "open_terminal_request",
  "list_worktrees_request",
  "remove_worktree_request",
  "forget_room_request",
  "list_projects_request",
  "change_layout_request",
  "start_session_request",
  "device_info_request",
  "set_session_ref_request",
  "plan_reset_card_request",
]);

function expectsReply(type: string): boolean {
  return REPLY_BEARING.has(type);
}

/** One awaited request of a peer. */
interface Awaiting {
  type: string;
  at: number;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Awaited requests per REMOTE PEER, shared by every channel of that peer and
 * owned by none of them. The host replaces the channel when the relay
 * reconnects, and the reply to a request that arrived on the old one may
 * leave through the new one (or the reverse). Keyed here, that request is
 * still settled and no false `no-reply` follows. An entry leaves on its
 * reply, on a drop after arrival, or when its timer fires.
 */
const awaitingByPeer = new Map<string, Map<string, Awaiting>>();

function getOrCreateAwaiting(peerId: string): Map<string, Awaiting> {
  let map = awaitingByPeer.get(peerId);
  if (!map) {
    map = new Map();
    awaitingByPeer.set(peerId, map);
  }
  return map;
}

function deleteAwaitingEntry(peerId: string, id: string): boolean {
  const map = awaitingByPeer.get(peerId);
  if (!map) return false;
  const entry = map.get(id);
  if (!entry) return false;
  clearTimeout(entry.timer);
  map.delete(id);
  if (map.size === 0) awaitingByPeer.delete(peerId);
  return true;
}

/** Issue #144 — clear pending reply timers for one peer (permanent
 *  teardown or revocation, so `frame-no-reply` does not fire 60 s later). */
export function clearAwaitingForPeer(peerId: string): void {
  const map = awaitingByPeer.get(peerId);
  if (!map) return;
  for (const entry of map.values()) clearTimeout(entry.timer);
  awaitingByPeer.delete(peerId);
}

/** Issue #144 — clear all pending reply timers across every peer (bulk
 *  teardown in `_goIdle`). */
export function clearAllAwaiting(): void {
  for (const map of awaitingByPeer.values()) {
    for (const entry of map.values()) clearTimeout(entry.timer);
  }
  awaitingByPeer.clear();
}

/** Read-only count of peers currently holding awaited requests (tests). */
export function awaitingPeerCount(): number {
  return awaitingByPeer.size;
}

/**
 * Issue #144 — one log line per event, for a host that keeps a per-room text
 * log. `event` names the outcome (`frame-in`, `frame-drop`, `frame-reply`,
 * `frame-no-reply`); `detail` carries the routing facts. Follow a request by
 * its id: `frame-in` followed by neither `frame-reply` nor `frame-drop` is a
 * handler that never answered; no `frame-in` at all is a frame that never
 * reached this process.
 */
export function formatFrameEvent(
  event: FrameTraceEvent,
  peerShort: string,
): { event: string; detail: string } {
  switch (event.kind) {
    case "in":
      return {
        event: "frame-in",
        detail: `type=${event.type}${event.id ? ` id=${event.id}` : ""} from=${peerShort} bytes=${event.bytes}`,
      };
    case "drop":
      return {
        event: "frame-drop",
        detail:
          `reason=${event.reason}${event.detail ? ` (${event.detail})` : ""}` +
          `${event.type ? ` type=${event.type}` : ""}${event.id ? ` id=${event.id}` : ""}` +
          `${event.bytes !== undefined ? ` from=${peerShort} bytes=${event.bytes}` : ` from=${peerShort}`}`,
      };
    case "reply":
      return {
        event: "frame-reply",
        detail:
          `type=${event.type} id=${event.id} as=${event.reply} to=${peerShort} ` +
          `${event.sent ? "sent" : "UNSENT relay-down"} ms=${event.ms}`,
      };
    case "no-reply":
      return {
        event: "frame-no-reply",
        detail: `type=${event.type} id=${event.id} from=${peerShort} ms=${event.ms}`,
      };
  }
}

/**
 * Plaintext PeerChannel backed by a RelayClient WebSocket.
 *
 * Usage (after pair_request handshake completes):
 *   const channel = new PlainPeerChannel(relay, appPeerId, myRoomId, onMsg)
 *   channel.send(serverMessage)          // base64-encodes JSON, routes via relay
 *   // incoming relay messages destined for appPeerId are auto-decoded
 *   // and delivered via onMessage callback
 *
 * `myRoomId` is the *local* Pi's room id — sent on every outbound envelope
 * so the app can correlate which Pi sent it (multi-pi support, plano 17).
 */
export class PlainPeerChannel implements PeerChannel {
  private readonly _unsubscribe: () => void;

  constructor(
    private readonly relay: RelayClient,
    private readonly remotePeerId: string,
    /**
     * This Pi's room id. Currently NOT injected in the outer envelope
     * (defensive — relay/app not yet ready). Kept in the constructor for
     * forward-compat so callers don't need to change again when we re-enable.
     */
    myRoomId: string | undefined,
    private readonly onMessage: (msg: ClientMessage) => void,
    /** Called when this specific peer connection is considered lost. */
    _onDisconnect?: () => void,
    /** Security fix 2026-08 — signing/verification policy. Optional so
     *  non-production callers (tests) keep the legacy unsigned wire format. */
    private readonly sigPolicy?: InnerSigPolicy,
    /** Issue #144 — optional ingress/egress trace (see [FrameTrace]). */
    private readonly trace?: FrameTrace,
  ) {
    const listener = (line: string) => this._onLine(line);
    relay.on("message", listener);
    this._unsubscribe = () => relay.off("message", listener);
    void _onDisconnect;
    void myRoomId;  // intentionally unused — see send() comment
  }

  // ── PeerChannel interface ──────────────────────────────────────────────────

  send(msg: ServerMessage): void {
    const ct = Buffer.from(JSON.stringify(msg)).toString("base64");
    // NOTE: `room` removed from the outer envelope until relay (W1.A) + app
    // (W1.C) accept the field. Multi-Pi multiplexing already works via
    // `room_id`/`room_meta` in the WS-level `hello` — outer routing stays by
    // `peer` alone. Re-add the field once downstream is ready.
    //
    // Security fix 2026-08 (dual-sig, PR #25 review #1): every outbound frame
    // carries BOTH signatures — `sig` (v1) so legacy recipients (app 1.3.0,
    // pre-#25 Pis) keep verifying, `sig2`+`ts` (v2) for the recipient binding
    // and replay window. Old relays drop the unknown fields (harmless); new
    // relays forward them verbatim.
    const outer: OuterEnvelope = { peer: this.remotePeerId, ct };
    const policy = this.sigPolicy;
    if (policy) {
      const ts = policy.now();
      outer.sig = signInnerCt(policy.keypair.secretKey, ct);
      outer.sig2 = signInnerCtV2(policy.keypair.secretKey, this.remotePeerId, ts, ct);
      outer.ts = ts;
    }
    // Best-effort delivery. The relay WS can be mid-reconnect (idle/NAT drop, or
    // a session_new/session-replacement teardown) when we push a server→app frame
    // — notably the action_ok/action_error ack a handler emits right after
    // newSession. `relay.send` throws "relay: not connected" in that window; since
    // this runs inside an async SDK event callback, letting it propagate becomes an
    // uncaughtException that kills the whole pi process. The relay auto-reconnects
    // and the app re-syncs via session_sync, so a dropped frame is recoverable — a
    // crash is not. Mirrors RelayClient.sendControl's no-op-when-closed policy.
    let sent = true;
    try {
      this.relay.send(JSON.stringify(outer));
    } catch {
      // relay down — drop this frame; reconnect + session_sync will recover
      sent = false;
    }
    this._traceReply(msg, sent);
  }

  /** Detaches from relay (does not close the relay itself). Pass
   *  `clearAwaiting: true` on permanent teardown or revocation so pending
   *  reply timers for this peer are dropped instead of logging `no-reply`. */
  detach(opts?: { clearAwaiting?: boolean }): void {
    this._unsubscribe();
    if (opts?.clearAwaiting) clearAwaitingForPeer(this.remotePeerId);
  }

  // ── Issue #144: ingress/egress trace ────────────────────────────────────────

  private _trace(event: FrameTraceEvent): void {
    try {
      this.trace?.(event);
    } catch {
      /* a failing trace must never break the frame path */
    }
  }

  private _traceDrop(
    reason: FrameDropReason,
    detail: string | undefined,
    bytes?: number,
    type?: string,
    id?: string,
  ): void {
    if (!this.trace) return;
    this._trace({
      kind: "drop",
      reason,
      ...(detail ? { detail } : {}),
      ...(type ? { type } : {}),
      ...(id ? { id } : {}),
      ...(bytes !== undefined ? { bytes } : {}),
    });
  }

  private _awaitReply(type: string, id: string): void {
    // The same id twice (an app retry) awaits the newer request only.
    deleteAwaitingEntry(this.remotePeerId, id);
    const awaiting = getOrCreateAwaiting(this.remotePeerId);
    if (awaiting.size >= MAX_AWAITING) {
      const oldest = awaiting.keys().next().value;
      if (oldest !== undefined) deleteAwaitingEntry(this.remotePeerId, oldest);
    }
    const timer = setTimeout(() => {
      const entry = awaitingByPeer.get(this.remotePeerId)?.get(id);
      if (!entry) return;
      deleteAwaitingEntry(this.remotePeerId, id);
      this._trace({ kind: "no-reply", type: entry.type, id, ms: Date.now() - entry.at });
    }, NO_REPLY_MS);
    // Never keep a process alive for a log line.
    timer.unref?.();
    awaiting.set(id, { type, at: Date.now(), timer });
  }

  /**
   * Issue #144 — the host dropped an awaited request after its arrival and
   * before any handler ran. Ends the wait and says why, so the log does not
   * later blame a handler that never saw it. A no-op without a trace, for an
   * id that is not awaited, or when called twice for one id.
   */
  noteDrop(id: string | undefined, detail: string): void {
    if (!this.trace || !id) return;
    const entry = awaitingByPeer.get(this.remotePeerId)?.get(id);
    if (!entry) return;
    deleteAwaitingEntry(this.remotePeerId, id);
    this._trace({ kind: "drop", reason: "router", detail, type: entry.type, id });
  }

  private _traceReply(msg: ServerMessage, sent: boolean): void {
    if (!this.trace) return;
    const replyTo = (msg as { in_reply_to?: unknown }).in_reply_to;
    if (typeof replyTo !== "string") return;
    const entry = awaitingByPeer.get(this.remotePeerId)?.get(replyTo);
    if (!entry) return;
    deleteAwaitingEntry(this.remotePeerId, replyTo);
    this._trace({
      kind: "reply",
      type: entry.type,
      id: replyTo,
      reply: String(msg.type),
      sent,
      ms: Date.now() - entry.at,
    });
  }

  // ── Incoming line from relay ────────────────────────────────────────────────

  private _onLine(line: string): void {
    let outer: OuterEnvelope;
    try {
      outer = JSON.parse(line) as OuterEnvelope;
    } catch {
      return; // malformed line
    }

    if (outer.peer !== this.remotePeerId) return;
    if (!outer.ct) return;
    const bytes = outer.ct.length;

    // Security fix 2026-08 + PR #25 review follow-up — end-to-end sender
    // verification. `peer` is the relay-asserted sender pubkey. Outcomes:
    //   sig2 present            → flip the unsigned-drop ratchet SYNCHRONOUSLY
    //                            (review #4/#24: a trailing unsigned frame must
    //                            not slip past the async gap), then STRICT v2
    //                            verify (dest + ts). Invalid → drop, NO v1
    //                            fallback (legit senders sign both; a broken
    //                            pair means tampering).
    //   sig only                → if the peer is v2-ratcheted, this is a
    //                            downgrade strip → drop (review #1/#25).
    //                            Else legacy v1 transition → verify & deliver.
    //   both absent             → deliver only pre-ratchet (legacy transition).
    // Replay dedup lives with the policy so it survives re-attachment.
    const policy = this.sigPolicy;
    if (policy) {
      const hasSig2 = typeof outer.sig2 === "string" && outer.sig2.length > 0;
      const hasSig = typeof outer.sig === "string" && outer.sig.length > 0;
      if (hasSig2 || hasSig) policy.onSignaturePresent(outer.peer);
      if (hasSig2) {
        const verdict = verifyInnerDual(
          outer.peer,
          policy.ownPeerId,
          outer.ct,
          outer.sig,
          outer.sig2,
          outer.ts,
          policy.now(),
        );
        if (!verdict.ok) {
          this._traceDrop("policy", verdict.reason, bytes);
          return;
        }
        policy.onV2Verified(outer.peer);
        policy.onSignatureVerified(outer.peer);
        this._deliver(outer.ct, bytes);
        return;
      }
      if (hasSig) {
        if (policy.peerV2(outer.peer)) {
          this._traceDrop("downgrade", undefined, bytes);
          return; // downgrade strip from a v2 peer
        }
        const verdict = verifyInnerDual(
          outer.peer,
          policy.ownPeerId,
          outer.ct,
          outer.sig,
          undefined,
          undefined,
          policy.now(),
        );
        if (!verdict.ok) {
          this._traceDrop("policy", verdict.reason, bytes);
          return;
        }
        this._deliver(outer.ct, bytes);
        return;
      }
      if (policy.requiresSignature(outer.peer)) {
        this._traceDrop("unsigned", undefined, bytes);
        return; // ratcheted, unsigned — drop
      }
    }
    this._deliver(outer.ct, bytes);
  }

  /** Auto-listener reconnect path (PR #25 review #3): deliver an
   *  already-verified ct through the normal pipeline — parse → dedup →
   *  onMessage — instead of bypassing the channel. Replays of a captured
   *  frame across a reconnect hit the same policy-level seen-id LRU. */
  deliverVerified(ct: string): void {
    this._deliver(ct);
  }

  private _deliver(ct: string, bytes: number = ct.length): void {
    let plaintext: string;
    try {
      plaintext = Buffer.from(ct, "base64").toString("utf8");
    } catch {
      this._traceDrop("undecodable", "not-base64", bytes);
      return;
    }

    let msg: unknown;
    try {
      msg = JSON.parse(plaintext);
    } catch {
      this._traceDrop("undecodable", "not-json", bytes);
      return;
    }

    if (!msg || typeof msg !== "object") {
      this._traceDrop("undecodable", "no-type", bytes);
      return;
    }
    const rec = msg as Record<string, unknown>;
    if (typeof rec.type !== "string") {
      this._traceDrop("undecodable", "no-type", bytes);
      return;
    }

    // Replay defense (PR #24/#25 reviews): ids already delivered for this
    // peer are replayed frames — drop. The LRU lives with the POLICY so it
    // survives channel re-creation on reconnect (review #3/#25); channels
    // without a policy (tests) keep a per-channel fallback LRU.
    //
    // BUG 2026-08-22 (ask_user stuck sheet): `extension_ui_response` frames
    // legitimately REUSE the originating request's id (the pi-ask flowId) —
    // a user RETRY after a rejected answer resends the exact same id. The
    // LRU ate the retry, so the bridge never saw it and the phone stayed
    // stuck. Responses are idempotent at the pi-ask level (an active flow
    // accepts it; a resolved flow answers flow_not_found), so they bypass
    // the dedupe. Streaming state (chunks/echoes) keeps full dedupe.
    //
    // Plan/189 (M6): a `user_message` sent again under its id is a "send
    // again" after a lost echo (the app repeats an attachment under the same
    // id on purpose, so one echo confirms one message). Dropped here, the
    // retry got no answer at all and the phone could never confirm it. It
    // reaches the router, which knows the ids this session accepted: it
    // confirms the repeat with the echo again and does not hand it to the
    // SDK a second time.
    const type = rec.type;
    const id = typeof rec.id === "string" ? rec.id : undefined;
    if (type !== "extension_ui_response" && type !== "user_message") {
      // With a policy the seen-id LRU lives there (it survives channel
      // re-creation); without one, in this channel. An empty or missing id
      // reaches the local LRU, which ignores it — as before.
      const replay =
        this.sigPolicy && id !== undefined
          ? this.sigPolicy.seenId(this.remotePeerId, id)
          : this._seenBeforeLocal(id);
      if (replay) {
        this._traceDrop("replay", undefined, bytes, type, id);
        return;
      }
    }

    // Issue #144 — arrival is traced for every frame; only requests whose
    // answer carries `in_reply_to` are awaited (see `expectsReply`).
    if (this.trace) {
      const hasId = id !== undefined && id.length > 0;
      this._trace({ kind: "in", type, ...(hasId && id ? { id } : {}), bytes });
      if (hasId && id && expectsReply(type)) this._awaitReply(type, id);
    }

    this.onMessage(msg as ClientMessage);
  }

  /** Fallback per-channel LRU when no policy is injected (test channels). */
  private readonly _seenLocal = new Map<string, true>();
  private _seenBeforeLocal(id: unknown): boolean {
    if (typeof id !== "string" || id.length === 0) return false;
    if (this._seenLocal.has(id)) return true;
    if (this._seenLocal.size >= 2048) {
      const oldest = this._seenLocal.keys().next().value;
      if (oldest !== undefined) this._seenLocal.delete(oldest);
    }
    this._seenLocal.set(id, true);
    return false;
  }
}
