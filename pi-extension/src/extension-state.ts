/**
 * The single source of truth for the remote-pi extension's mutable runtime
 * state.
 *
 * Historically `src/index.ts` held ~48 module-level `let _foo` singletons
 * scattered across 6000+ lines. That made the file un-splittable: every
 * helper read/wrote those singletons directly, so no cohesive block could
 * move to its own module without losing access to the state it needs.
 *
 * Consolidating them into one exported `ext` object is the foundation that
 * unblocks the domain split (images, commands, lifecycle, …). Any module can
 * now `import { ext }` and reach the live state. Property mutation
 * (`ext.relay = x`) is legal on an imported `const` object — unlike
 * reassigning an imported binding — which is why this is an object, not a set
 * of `export let`.
 *
 * Imports are type-only except the lightweight MeshDeliveryRegistry. That
 * class has no SDK/runtime imports; its back-reference here is type-only, so
 * the lazy boundary stays acyclic at runtime.
 *
 * Field names drop the historical `_` prefix — they are the public properties
 * of the state object, not "private helpers" of a monolith. The state-machine
 * value keeps the name `state` (`ext.state`), matching the codebase vocabulary
 * ("idle → started").
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RelayClient } from "./transport/relay_client.js";
import type { PlainPeerChannel } from "./transport/peer_channel.js";
import type { MeshNode } from "./session/mesh_node.js";
import type { PeerInfo } from "./session/broker.js";
import type { DaemonInfo } from "./daemon/control_protocol.js";
import type { SelfRevoke } from "./mesh/self_revoke.js";
import type { MeshTopologySnapshot } from "./mesh/siblings.js";
import type { AcquiredLock } from "./session/cwd_lock.js";
import type { FileIndex } from "./session/file_index.js";
import type { ExtensionUiBridge } from "./extension_ui_bridge.js";
import type { UiMirror } from "./extension_ui_mirror.js";
import { MeshDeliveryRegistry } from "./session/mesh_delivery.js";
import { DelegationTracker } from "./session/delegations.js";
import { SeenReceipts } from "./session/receipts.js";
import { createOriginState, type OriginState } from "./session/message_origins.js";
import { interruptDefaultEnabled } from "./session/interrupt_policy.js";
import type { Ed25519Keypair } from "./pairing/crypto.js";
import type { JournaledFrame, QueuedMessageItem, ThinkingLevel, WireGhRef, WireGitStatus, WireImage, WireSessionStats } from "./protocol/types.js";
import type { PlanUsage } from "./plan-usage.js";

// ── Shared light constants (plan/143: live here so BOTH the thin entry and
//    the lazy runtime can import them without pulling heavy modules) ──

/** Sentinel prefix for a transparent control message an RPC client sends on the
 *  `prompt` channel (stdin). The `input` hook intercepts it, runs the action,
 *  and swallows it (`action:"handled"`) so it never becomes an LLM turn or
 *  transcript entry. Starts with NUL so it can't collide with real user input
 *  and doesn't begin with "/" (which would route to the command parser). */
export const CTRL_PREFIX = "\x00remote-pi-ctrl:";

// ── State-shape types (moved here from index.ts — they describe state contents) ─

export type RemoteState = "idle" | "started";

/** Relay connectivity as seen by an RPC client (Cockpit). Derived from
 *  `ext.state` + `ext.relay`. */
export type RelayConnectivity = "connected" | "reconnecting" | "disconnected";

/** Context-window fill published as `room_meta.context_usage`. */
export type WireContextUsage = { tokens: number | null; contextWindow: number; percent: number | null };

/** The SDK's full Model shape (what `ExtensionAPI.setModel` expects). */
export type FullSdkModel = Parameters<ExtensionAPI["setModel"]>[0];

export type ReceivedImageDetails = {
  messageId: string;
  index: number;
  mime: string;
  size?: number;
  path?: string;
  previewPath?: string;
  text?: string;
  error?: string;
  reason?: string;
};

/** Inbound message shape accumulated for session_sync replay. `role` is a
 *  widened union (the SDK emits a handful of literal roles plus free-form
 *  strings), and every field but `role` is optional. Mirrors the shape the
 *  `message_end` hook pushes verbatim. */
export type BufferMsg = {
  role: "user" | "assistant" | "toolResult" | string;
  content?: unknown;
  timestamp?: number;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  usage?: { input?: number; output?: number };
  /** Plan/32: pre-compaction token count, set on the synthetic
   *  `role:"compaction"` marker pushed in `session_compact`. */
  tokensBefore?: number;
  /** Plan/172 — wall time of the tool's `execute()` in ms (monotonic clock).
   *  Present on `toolResult` rows recorded by a current SDK; absent on legacy
   *  sessions and when the tool did not run. Replayed as `duration_ms`. */
  durationMs?: number;
};

/** An app steer not yet taken out of the SDK's queue. `imageOnly` marks a
 *  steer sent without a caption (plan/189): its text cannot identify it, so
 *  the SDK's row is matched by its image block instead. */
export type PendingSteer = { id: string; text: string; imageOnly?: boolean };

/** Plan/127 — a follow-up user_message held until the running turn ends.
 *  Echoed to owners immediately (a committed follow-up bubble); its turn is
 *  started by `_maybeDrainFollowUp` on turn_end, which sets currentTurnId to
 *  its id so the streaming chunks attribute correctly.
 *  Plan/189 — `images` rides along, so an attached image follows the same path. */
export type PendingFollowUp = { id: string; text: string; images?: WireImage[] };

/** Plan/189 — an app message the extension accepted (echoed) but could not
 *  hand to the SDK yet, because the SDK refuses prompts while a manual
 *  compaction runs and reports that rejection only to its host. Flushed by
 *  `_retryRefusedHandOffs` as soon as the SDK takes prompts again. */
export type HeldUserMessage = {
  id: string;
  text: string;
  images?: WireImage[];
  /** Delivered as a steer (into a running turn) instead of a fresh turn. */
  shouldSteer: boolean;
  /** The phone asked for a follow-up. Whether that is still possible is
   *  decided when the message leaves the hold (M4a): a turn that started
   *  meanwhile gets it as a follow-up behind it, an idle SDK as a turn. */
  followUp?: boolean;
  /** Plan/109 one-shot model override that rides with a fresh-turn message. */
  model?: { provider: string; id: string };
};

export type AndroidQueuedItem = QueuedMessageItem & { editable: true };

export type MeshEnvelope = { id: string; from: string; re: string | null; body: unknown };

/** Plan/180 — locally spawned headless worker before it appears in broker/supervisor. */
export type PendingHeadlessSpawn = {
  address: string;
  cwd: string;
  name: string;
  model?: string;
  startedAt: number;
};

// ── The state object ──────────────────────────────────────────────────────────

export interface ExtensionState {
  // connection / state machine
  state: RemoteState;
  relay: RelayClient | null;
  lastRelayStatus: RelayConnectivity | null;
  relayUrl: string | null;
  peerShort: string;                 // shortid of the most recently attached peer (UX hint)
  activePeers: Map<string, PlainPeerChannel>;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnectAttempt: number;
  /** Upstream #128 — background retry for a FAILED INITIAL `relay.connect()`.
   *  Distinct from `reconnectTimer`, which only engages (via `_onRelayClose`)
   *  once a connection was established; a first-connect failure never reaches
   *  `state === "started"`, so without this nothing retries and a daemon
   *  whose boot raced DNS stays offline until a manual restart. */
  initialConnectRetryTimer: ReturnType<typeof setTimeout> | null;
  initialConnectRetryAttempt: number;
  /** Delay before the one-shot owner-presence re-subscribe (the relay may
   *  not have propagated a freshly paired owner's blob yet). Test-shrinkable
   *  via `_setPresenceResubscribeMsForTest` in the entry. */
  presenceResubscribeMs: number;
  relayLifecycleGeneration: number;
  rootLifecycleGeneration: number;
  cmdRootInFlight: Promise<void> | null;

  // room / model / context meta
  myRoomId: string | null;
  myRoomMeta: {
    name: string;
    cwd: string;
    model?: string;
    /** Plan/161 — provider id slug of the current model ("zai", "anthropic",
     *  …). Rides room_meta alongside `model` so the app can group sessions
     *  by provider; absent when the SDK hasn't resolved one yet. */
    provider?: string;
    thinking?: ThinkingLevel;
    working?: boolean;
    /** Plan/134 — true while a blocking user-facing ctx.ui prompt (any
     *  extension's confirm/select/input/editor/custom) is open. Independent
     *  of `working`: the turn is still open while the prompt blocks. */
    waiting_for_input?: boolean;
    /** Latest LLM turn failed at the provider (rate limit, API error, etc.).
     *  Cleared when a new turn/session starts; surfaced red on Home. */
    provider_error?: boolean;
    git?: WireGitStatus | null;
    context_usage?: WireContextUsage | null;
    /** Plan/149 — GitHub ref linked to this session (manual/gh-sourced).
     *  Mirrors the rooms-registry entry; pushed at change time. */
    gh_ref?: WireGhRef | null;
    /** Plan/149 — chat-scan suggestion (source "chat"). Ephemeral: never
     *  persisted to the registry, only carried in room_meta so the app can
     *  offer a one-tap link. */
    gh_suggestion?: WireGhRef | null;
    /** Plan/149 — activity counters, pushed ONLY at turn boundaries. */
    stats?: WireSessionStats | null;
    /** Plan/156 — subscription usage of the current model's provider
     *  (account-scoped: survives same-provider model switches, cleared
     *  only when the provider changes). Opaque to the relay, like
     *  context_usage. */
    plan_usage?: PlanUsage | null;
  } | null;
  currentModel: string | undefined;
  /** Plan/156 — provider id of the current model ("zai", …), when
   *  resolvable. Drives plan-usage probing; null = unknown/off. */
  currentProvider: string | null;
  /** Plan/156 — plan-usage probe lifecycle: recurring refresh timer, last
   *  successful publish (throttle + payload dedupe), in-flight guard. */
  planUsageTimer: ReturnType<typeof setInterval> | null;
  planUsageLastPublishAt: number;
  planUsageLastPayload: PlanUsage | null;
  planUsageInFlight: boolean;
  /** Plan/157 — single-flight guard for reset-card redemptions: two rapid
   *  confirm taps (or a retry racing a slow first POST) must never burn two
   *  cards. Set while a redeem POST is in flight. */
  planResetInFlight: boolean;
  currentThinking: ThinkingLevel | undefined;
  pendingModelRevert: FullSdkModel | null;
  sessionStartedAt: number | null;
  /** Plan/152 — SDK session ID persisted in the room registry for exact
   *  terminal resume after the process goes offline. */
  piSessionId: string | null;
  /** Plan/137 — the two OR-ed sources behind `myRoomMeta.waiting_for_input`:
   *  the SDK's `ui_prompt_start/end` signal (plan/134, any blocking ctx.ui
   *  prompt) and the ask-bridge's active-flow signal (fallback for pis that
   *  don't emit the events). Kept as separate booleans so one source's
   * falling edge can't clear a still-open prompt from the other source. */
  waitingSdkInput: boolean;
  waitingBridgeFlow: boolean;
  /** Plan/190 — grace period (ms) before a dialog nobody can see (headless,
   *  no app attached) is answered with its cancel value. 0 disables it. */
  uiMirrorUnattendedMs: number;

  // Plan/145 — delivery ledger. `roomSeq` is the seq of the last stamped
  // broadcast (0 = none yet); `roomJournal` is a bounded ring of the most
  // recent stamped frames, replayed on demand when an app reports itself
  // behind (`report_seq`). The epoch IS `sessionStartedAt` — both fields
  // share its lifecycle (preserved across stop/start cycles, reset when the
  // epoch is restamped: `_resetSessionForNew`, `resetExtensionState`).
  roomSeq: number;
  roomJournal: JournaledFrame[];
  /** Plan/149 — running session-slot counters (cumulative per room, seeded
   *  from the rooms registry at relay connect so a `pi --continue` resumes
   *  the totals). Pushed ONLY at turn boundaries — never per message. */
  statsTurns: number;
  statsUserMsgs: number;

  // mesh
  meshNode: MeshNode | null;
  sessionName: string | null;
  sessionPeerCount: number;
  meshJoinGeneration: number;
  /** Per-pi delivery state plus the owner whose MeshNode receives envelopes. */
  meshDelivery: MeshDeliveryRegistry;
  /** Plan/180 — in-memory tracker for outgoing mesh delegations (zero context bloat). */
  delegations: DelegationTracker;
  /** Plan/182 — in-memory `seen` receipts for our sends (informational only). */
  seenReceipts: SeenReceipts;
  /** Plan/180 — latest structured peer roster from the local broker. */
  peersDetailed: PeerInfo[];
  /** Plan/180 — latest supervisor daemon snapshot (interactive TUI only). */
  supervisorDaemons: DaemonInfo[];
  /** Plan/180 — last observed supervisor reachability (null = not probed yet). */
  supervisorOnline: boolean | null;
  /** Plan/180 — transient headless spawns awaiting broker/supervisor confirmation. */
  pendingHeadlessSpawns: Map<string, PendingHeadlessSpawn>;
  /** Plan/180 — gentle periodic supervisor sync while headless/crashed slots exist. */
  headlessRefreshTimer: ReturnType<typeof setInterval> | null;
  /** Plan/180 — debounced supervisor probe triggered by peer join/leave. */
  supervisorDebounceTimer: ReturnType<typeof setTimeout> | null;
  /** Plan/180 — live UI subscribers (e.g. open Mesh Inspector Dialog). */
  uiStateListeners: Set<() => void>;
  /** Plan/180 — unsubscribe handle for the runtime's delegation footer hook. */
  delegationFooterUnsub: (() => void) | null;
  /** Plan/182 — stop handle for the coalesced inbox-depth presence publisher. */
  stopQueuePresence: (() => void) | null;
  /** Plan/183 — whether priority interrupts (`$rp_interrupt`) are enabled for this session. */
  interruptEnabled: boolean;
  /** Plan/183 — explicit `/remote-pi interrupt on|off` choice; null = follow `REMOTE_PI_INTERRUPT`. */
  interruptOverride: boolean | null;

  // lifecycle flags
  disposed: boolean;
  autoInited: boolean;
  hasGlobalPairings: boolean;

  // agent run / turn
  agentRunActive: boolean;
  /** Plan/182 — `Date.now()` at the start of the current run (published as
   *  `busy_since`); null while idle. */
  agentRunStartedAt: number | null;
  agentRunGeneration: number;
  /** Replayable text of the in-flight agent run (plan/143: moved from main's
   *  module scope so the thin entry's inline `message_update` path can
   *  accumulate it without loading the runtime). */
  turnText: string;
  turnTextTurn: string | null;
  currentTurnId: string | null;
  /** Plan/172 — start time (epoch ms, SDK assistant-message timestamp) of
   *  the LLM reply currently streaming. Recorded by the thin entry's
   *  `message_start` hook (ungated) so a later `tool_request` can name the
   *  reply that issued the call (`reply_ts`), and so live `agent_chunk` frames
   *  carry the same reply-start time a replayed `agent_message` does. */
  assistantMsgTs: number | null;
  messageBuffer: BufferMsg[];
  /** Plan/128 — cached durable `.jsonl` index (metadata only); the volatile
   *  in-RAM tail stays in `messageBuffer`. Null until first `session_sync`. */
  historyIndex: FileIndex | null;
  pendingSteers: PendingSteer[];
  lastConsumedSteerText: string | null;
  queuedItems: AndroidQueuedItem[];
  pendingFollowUps: PendingFollowUp[];
  /** Plan/189 — accepted app messages waiting for the SDK to take prompts
   *  again (see `HeldUserMessage`), plus their retry poll. `heldFlushPollMs`
   *  is test-shrinkable and preserved across resets. */
  heldUserMessages: HeldUserMessage[];
  heldFlushTimer: ReturnType<typeof setTimeout> | null;
  heldFlushAttempts: number;
  heldFlushPollMs: number;
  /** Plan/178 — the app id behind each persisted user row. */
  messageOrigins: OriginState;
  /** Plan/189 (M6) — the message ids this process accepted, oldest first,
   *  with the steer flag their echo carried. A send that repeats one is
   *  confirmed again and not handed to the SDK a second time. Kept across a
   *  session switch on purpose; bounded (see `_HANDLED_MESSAGE_MAX`). */
  handledMessageIds: Map<string, boolean>;

  // pi api + bridges
  pi: ExtensionAPI | null;
  extensionUiBridge: ExtensionUiBridge | null;
  /** Plan/190 — mirrors every blocking ctx.ui dialog (select / confirm /
   *  input / editor) of every extension to the paired app. Null until a
   *  dialog-capable `ctx.ui` was seen (session_start / agent_start). */
  uiMirror: UiMirror | null;
  stopAutoListener: (() => void) | null;

  // identity / self-revoke
  cachedEd25519: Ed25519Keypair | null;
  selfRevoke: SelfRevoke | null;
  selfRevokeEpoch: number;
  selfRevokeTopologyReadyEpoch: number;
  selfRevokeTopology: MeshTopologySnapshot | null;

  // cwd lock
  cwdLock: AcquiredLock | null;
  lockedName: string | null;

  // git status polling
  gitRefreshTimer: ReturnType<typeof setInterval> | null;
  lastGitStatus: WireGitStatus | null | undefined;

  // captured contexts (refreshed by session_start / each command)
  lastCtx: Pick<ExtensionContext, "ui" | "abort" | "cwd"> | null;
  lastEventCtx: Pick<ExtensionContext, "compact" | "abort" | "ui" | "getContextUsage"> | null;

  // received-image preview pipeline (mutable accumulator)
  imageCacheDir: string | undefined;
  pendingReceivedImagePreviews: ReceivedImageDetails[];
}

export const ext: ExtensionState = {
  // connection / state machine
  state: "idle",
  relay: null,
  lastRelayStatus: null,
  relayUrl: null,
  peerShort: "",
  activePeers: new Map<string, PlainPeerChannel>(),
  reconnectTimer: null,
  reconnectAttempt: 0,
  initialConnectRetryTimer: null,
  initialConnectRetryAttempt: 0,
  presenceResubscribeMs: 10_000,
  uiMirrorUnattendedMs: 10 * 60 * 1000,
  relayLifecycleGeneration: 0,
  rootLifecycleGeneration: 0,
  cmdRootInFlight: null,

  // room / model / context meta
  myRoomId: null,
  myRoomMeta: null,
  currentModel: undefined,
  currentProvider: null,
  planUsageTimer: null,
  planUsageLastPublishAt: 0,
  planUsageLastPayload: null,
  planUsageInFlight: false,
  planResetInFlight: false,
  currentThinking: undefined,
  pendingModelRevert: null,
  sessionStartedAt: null,
  piSessionId: null,
  waitingSdkInput: false,
  waitingBridgeFlow: false,
  roomSeq: 0,
  roomJournal: [],
  /** Plan/149 — running session-slot counters (cumulative per room, seeded
   *  from the rooms registry at relay connect so a `pi --continue` resumes
   *  the totals). Pushed ONLY at turn boundaries — never per message. */
  statsTurns: 0,
  statsUserMsgs: 0,

  // mesh
  meshNode: null,
  sessionName: null,
  sessionPeerCount: 0,
  meshJoinGeneration: 0,
  meshDelivery: new MeshDeliveryRegistry(),
  delegations: new DelegationTracker(),
  seenReceipts: new SeenReceipts(),
  peersDetailed: [],
  supervisorDaemons: [],
  supervisorOnline: null,
  pendingHeadlessSpawns: new Map<string, PendingHeadlessSpawn>(),
  headlessRefreshTimer: null,
  supervisorDebounceTimer: null,
  uiStateListeners: new Set<() => void>(),
  delegationFooterUnsub: null,
  stopQueuePresence: null,
  interruptEnabled: interruptDefaultEnabled(),
  interruptOverride: null,

  // lifecycle flags
  disposed: false,
  autoInited: false,
  hasGlobalPairings: false,

  // agent run / turn
  agentRunActive: false,
  agentRunStartedAt: null,
  agentRunGeneration: 0,
  turnText: "",
  turnTextTurn: null,
  currentTurnId: null,
  assistantMsgTs: null,
  messageBuffer: [],
  historyIndex: null,
  pendingSteers: [],
  lastConsumedSteerText: null,
  queuedItems: [],
  pendingFollowUps: [],
  heldUserMessages: [],
  heldFlushTimer: null,
  heldFlushAttempts: 0,
  heldFlushPollMs: 250,
  messageOrigins: createOriginState(),
  handledMessageIds: new Map(),

  // pi api + bridges
  pi: null,
  extensionUiBridge: null,
  uiMirror: null,
  stopAutoListener: null,

  // identity / self-revoke
  cachedEd25519: null,
  selfRevoke: null,
  selfRevokeEpoch: 0,
  selfRevokeTopologyReadyEpoch: -1,
  selfRevokeTopology: null,

  // cwd lock
  cwdLock: null,
  lockedName: null,

  // git status polling
  gitRefreshTimer: null,
  lastGitStatus: undefined,

  // captured contexts
  lastCtx: null,
  lastEventCtx: null,

  // received-image preview pipeline
  imageCacheDir: undefined,
  pendingReceivedImagePreviews: [],
};

/**
 * Reset every field to its initial value. Useful for test isolation and for
 * the `session_shutdown` teardown path. Mutates `ext` in place so all importers
 * see the reset.
 */
export function resetExtensionState(): void {
  // Plan/190 — the old mirror's prompts and timers belong to the state being
  // reset. Its wrappers stay on ctx.ui and pass dialogs through from here on.
  ext.uiMirror?.dispose();
  // Invalidate queued delivery callbacks before resetting their generations.
  ext.meshDelivery.disposeAll();
  // A reset must not orphan live timers: nulling the field without
  // clearTimeout leaves a scheduled callback that could fire against the
  // zeroed generations (upstream #128 hardening — `_scheduleInitialConnectRetry`
  // re-checks the captured generation, and clearing here closes the collision
  // window where a post-reset `++relayLifecycleGeneration` re-issues a value a
  // stale timer still holds).
  if (ext.reconnectTimer !== null) clearTimeout(ext.reconnectTimer);
  if (ext.initialConnectRetryTimer !== null) clearTimeout(ext.initialConnectRetryTimer);
  // Plan/156 — same orphaned-timer rule for the plan-usage refresh.
  if (ext.planUsageTimer !== null) clearInterval(ext.planUsageTimer);
  // Plan/189 — a held message belongs to the session being reset.
  if (ext.heldFlushTimer !== null) clearTimeout(ext.heldFlushTimer);
  // Plan/180 — clear headless/supervisor sync timers and observers.
  if (ext.headlessRefreshTimer !== null) clearInterval(ext.headlessRefreshTimer);
  if (ext.supervisorDebounceTimer !== null) clearTimeout(ext.supervisorDebounceTimer);
  ext.delegationFooterUnsub?.();
  ext.delegationFooterUnsub = null;
  ext.stopQueuePresence?.();
  ext.stopQueuePresence = null;
  ext.delegations.reset();
  ext.seenReceipts.clear();
  ext.uiStateListeners.clear();
  ext.pendingHeadlessSpawns.clear();
  Object.assign(ext, {
    state: "idle",
    relay: null,
    lastRelayStatus: null,
    relayUrl: null,
    peerShort: "",
    activePeers: new Map<string, PlainPeerChannel>(),
    reconnectTimer: null,
    reconnectAttempt: 0,
    initialConnectRetryTimer: null,
    initialConnectRetryAttempt: 0,
    // Preserved across resets (was a module-level let before plan/143): tests
    // shrink it via _setPresenceResubscribeMsForTest and expect it to stick.
    presenceResubscribeMs: ext.presenceResubscribeMs,
    uiMirrorUnattendedMs: ext.uiMirrorUnattendedMs,
    relayLifecycleGeneration: 0,
    rootLifecycleGeneration: 0,
    cmdRootInFlight: null,
    myRoomId: null,
    myRoomMeta: null,
    currentModel: undefined,
    currentProvider: null,
    // Plan/156 — cleared above with the other timers.
    planUsageTimer: null,
    planUsageLastPublishAt: 0,
    planUsageLastPayload: null,
    planUsageInFlight: false,
    planResetInFlight: false,
    currentThinking: undefined,
    pendingModelRevert: null,
    sessionStartedAt: null,
    piSessionId: null,
    waitingSdkInput: false,
    waitingBridgeFlow: false,
    roomSeq: 0,
    roomJournal: [],
    // Plan/149 — counters reset with the room lifecycle (a reset re-seeds
    // from the registry at the next relay connect).
    statsTurns: 0,
    statsUserMsgs: 0,
    meshNode: null,
    sessionName: null,
    sessionPeerCount: 0,
    meshJoinGeneration: 0,
    meshDelivery: ext.meshDelivery,
    delegations: ext.delegations,
    seenReceipts: ext.seenReceipts,
    peersDetailed: [],
    supervisorDaemons: [],
    supervisorOnline: null,
    pendingHeadlessSpawns: ext.pendingHeadlessSpawns,
    headlessRefreshTimer: null,
    supervisorDebounceTimer: null,
    uiStateListeners: ext.uiStateListeners,
    delegationFooterUnsub: null,
  stopQueuePresence: null,
    interruptEnabled: interruptDefaultEnabled(),
    interruptOverride: null,
    disposed: false,
    autoInited: false,
    hasGlobalPairings: false,
    agentRunActive: false,
    agentRunStartedAt: null,
    agentRunGeneration: 0,
    turnText: "",
    turnTextTurn: null,
    currentTurnId: null,
    assistantMsgTs: null,
    messageBuffer: [],
    historyIndex: null,
    pendingSteers: [],
    lastConsumedSteerText: null,
    queuedItems: [],
    pendingFollowUps: [],
    heldUserMessages: [],
    heldFlushTimer: null,
    heldFlushAttempts: 0,
    // Preserved across resets, like presenceResubscribeMs (tests shrink it).
    heldFlushPollMs: ext.heldFlushPollMs,
    messageOrigins: createOriginState(),
  handledMessageIds: new Map(),
    pi: null,
    extensionUiBridge: null,
    uiMirror: null,
    stopAutoListener: null,
    cachedEd25519: null,
    selfRevoke: null,
    selfRevokeEpoch: 0,
    selfRevokeTopologyReadyEpoch: -1,
    selfRevokeTopology: null,
    cwdLock: null,
    lockedName: null,
    gitRefreshTimer: null,
    lastGitStatus: undefined,
    lastCtx: null,
    lastEventCtx: null,
    imageCacheDir: undefined,
    pendingReceivedImagePreviews: [],
  } satisfies ExtensionState);
}
