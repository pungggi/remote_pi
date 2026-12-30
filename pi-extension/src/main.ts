/**
 * remote-pi — lazy runtime module (plan/143, issue #61).
 *
 * This is the ENTIRE former monolith entry (index.ts) minus the factory:
 * helpers, `_cmd*` implementations, relay/mesh/pairing lifecycle, CLI
 * handlers. The thin entry (index.ts) registers every command and event hook
 * with cheap wrappers and dynamic-imports THIS module at use sites, keeping
 * pi startup free of this graph (ws, qrcode-terminal, @noble/ed25519, …).
 *
 * State machine:  idle -> started -> paired
 *   /remote-pi (root)   connects (idle -> started)
 *   /remote-pi pair     shows QR for new peers (started, async -> paired via auto-listener)
 *   /remote-pi stop     closes everything (any -> idle)
 *
 * Pairing (post plano 06 — sem Noise XX):
 *   App sends inner `pair_request` (id, token, device_name) over an opaque channel.
 *   Pi validates the token via qrSession.consumeToken, saves the peer in peers.json
 *   {name, remote_epk, paired_at} and replies `pair_ok` (or `pair_error`).
 *   `ct` is base64(JSON.stringify(inner)) — no cipher, no MAC.
 *
 * Known-peer reconnection:
 *   If a message arrives in `started` state from an epk present in
 *   peers.json, the auto-listener promotes straight to `paired` without a new
 *   pair_request, creating the PlainPeerChannel and routing the message.
 */

import { Type } from "typebox";
import { createHash, randomUUID } from "node:crypto";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionFactory,
  InputEvent,
  MessageEndEvent,
  MessageStartEvent,
  MessageUpdateEvent,
  SessionCompactEvent,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
  UIPromptStartEvent,
} from "@earendil-works/pi-coding-agent";
import { SettingsManager, convertToPng } from "@earendil-works/pi-coding-agent";
import { type Ed25519Keypair } from "./pairing/crypto.js";
import { buildQRUri, qrSession, renderQRAscii, clampPairTtlMs, TOKEN_TTL_MS } from "./pairing/qr.js";
import { piperHomeDir, readRoomsRegistry, upsertRoom, upsertRoomMeta, type RoomsRegistryEntry } from "./session/rooms_registry.js";
import { createOriginState, lookupOrigin, rememberOrigin, takeOrigin, trackOrigin } from "./session/message_origins.js";
import { readStartModel } from "./session/start_model.js";
import {
  applyRefWithPrecedence,
  ghPrViewRef,
  mergeManualRef,
  sameRef,
  scanTextForRefSuggestion,
} from "./session/ref_ingest.js";
import {
  addPeer,
  getOrCreateEd25519Keypair,
  KeyringUnavailableError,
  PairedIdentityMissingError,
  listPeers,
  markPeerSigning,
  removePeer,
  snapshotOwnerPubkeys,
  conditionalRemovePeer,
  type PeerRecord,
} from "./pairing/storage.js";
import { signInnerCt, signInnerCtV2, verifyInnerDual } from "./transport/inner_sig.js";
import { MeshClient } from "./mesh/client.js";
import {
  canonicalizeEd25519PublicKey,
  decodeEd25519PublicKey,
  publicKeyFingerprint,
} from "./mesh/encoding.js";
import { SelfRevoke } from "./mesh/self_revoke.js";
import type { MeshTopologySnapshot } from "./mesh/siblings.js";
import type {
  ClientMessage,
  JournaledFrame,
  PairErrorCode,
  RpControlOp,
  RpControlRequest,
  RpControlResult,
  ServerMessage,
  SessionActionMessage,
  SessionHistoryEvent,
  ThinkingLevel,
  WireImage,
  WireModel,
  QueuedMessageItem,
} from "./protocol/types.js";
import { RelayClient, RoomAlreadyOpenError } from "./transport/relay_client.js";
import {
  PlainPeerChannel,
  clearAllAwaiting,
  clearAwaitingForPeer,
  formatFrameEvent,
  type FrameDropReason,
  type FrameTrace,
} from "./transport/peer_channel.js";
import {
  createExtensionUiBridge,
  type ExtensionUiBridge,
  type FlowLifecycleEvent,
} from "./extension_ui_bridge.js";
import {
  createUiMirror,
  type MirroredPromptEvent,
  type PromptWinner,
  type UiMirror,
  type UiMirrorHooks,
  type UiMirrorHost,
} from "./extension_ui_mirror.js";
import { DEVICE_ROOM, roomIdFor } from "./rooms.js";
import { registerAgentTools } from "./session/tools.js";
import { readPackageVersion } from "./version.js";
import {
  resolveCurrentSessionFile,
  refreshIndex,
  readMessages,
  streamPageBefore,
  decodeCursor,
  encodeCursor,
  type FileIndexEntry,
} from "./session/file_index.js";
import {
  AGENT_FILE_CHUNK_RAW_BYTES,
  loadRegistryEntries,
  registryPathForSession,
  registryTargetForCwd,
  type AgentFileRegistryEntry,
} from "./session/file_registry.js";
import { formatPeerInventory } from "./session/peer_inventory.js";
import { MeshNode } from "./session/mesh_node.js";
import { throttleLatest } from "./session/presence_throttle.js";
import type { MeshDrainContext, MeshDeliveryController } from "./session/mesh_delivery.js";
import {
  handleSessionCompact,
  handleSessionShutdown,
  handleModelSet,
  handleThinkingSet,
  handleListModels,
  type ActionCtx,
  type ActionModelRegistry,
  type ActionReplySender,
} from "./actions/handlers.js";
import { handleGitStatus, getGitStatus } from "./actions/git_status.js";
import type { WireGhRef, WireGitStatus, WireSessionStats } from "./protocol/types.js";
import { SAFE_MODEL_TOKEN, parseSpawnThinking } from "./protocol/types.js";
import { AGY_TMUX_SIZE, handleOpenTerminal, handleListWorktrees, handleRemoveWorktree, createWorktree, openTerminalTab, startModelProblem } from "./actions/open_terminal.js";
import { handleForgetRoom } from "./actions/forget_room.js";
import { handleStartSession } from "./actions/start_session.js";
import { filterLocalPiPeers, type LivePeer } from "./actions/start_guard.js";
import { handleDeviceInfo } from "./actions/device_info.js";
import { listAgyModels, probeAgy } from "./actions/agent_models.js";
import { enrichAndFilterModels, loadModelProfiles } from "./actions/model_profiles.js";
import { buildAgentCommand } from "./actions/launch.js";
import { parseAgentKind } from "./protocol/agent_selection.js";
import { handleListProjects } from "./projects/handlers.js";
import { handleChangeLayout } from "./actions/change_layout.js";
import { ensureModelRegistry } from "./actions/registry.js";
import { planUsageProbes, readProviderApiKey, redeemZaiResetCard, type PlanUsage } from "./plan-usage.js";
import {
  ensureGlobalDirs,
  LOCAL_SESSION_NAME,
  sessionAuditPath,
  sessionSockPath,
  skillsDir,
} from "./session/global_config.js";
import { acquireCwdLock, type AcquiredLock } from "./session/cwd_lock.js";
import { addDaemon, listDaemons, removeDaemon } from "./daemon/registry.js";
import { callSupervisor, supervisorOnline, SupervisorOfflineError } from "./daemon/client.js";
import type { ControlRequest, DaemonInfo } from "./daemon/control_protocol.js";
import { EXIT_DAEMON_FRESH_SESSION } from "./daemon/rpc_child.js";
import { installService, uninstallService, linkCliBinaries, unlinkCliBinaries } from "./daemon/install.js";
import {
  defaultAgentName,
  effectiveAutoStartRelay,
  loadLocalConfig,
  localConfigExists,
  saveLocalConfig,
} from "./session/local_config.js";
import { runSetupWizard, type WizardUI } from "./session/setup_wizard.js";
import { isPiSubagentChildProcess } from "./session/pi_subagent.js";
import { quoteWindowsShellArgs } from "./session/shell_quote.js";
import type { InstalledAgyPluginPaths } from "./session/agy_plugin.js";
import type { PeerInfo, PeerKind } from "./session/broker.js";
import { isValidPeerKind, isValidPeerModel, MAX_MODEL_LENGTH } from "./session/peer_limits.js";
import { updateFooter, type FooterState, type FooterTheme } from "./ui/footer.js";
import {
  buildMeshSnapshot,
  formatHeadlessStatus,
  normalizeMatchPath,
  type MeshNodeView,
  type MeshSnapshot,
} from "./ui/mesh_snapshot.js";
import type { MeshDialogActionResult } from "./ui/mesh_dialog.js";
import { join, dirname, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { appendFileSync, chmodSync, mkdtempSync, mkdirSync, copyFileSync, existsSync, unlinkSync, readFileSync, statSync, writeFileSync, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import type { Stats } from "node:fs";
import { createInterface } from "node:readline";
import { spawnSync } from "node:child_process";
import { hostname, tmpdir } from "node:os";
import {
  kDefaultRelayUrl,
  resolveRelayUrl,
  resolveAdvertisedRelayUrl,
  saveConfig,
  isValidRelayUrl,
  isWebSocketScheme,
  toWebSocketUrl,
} from "./config.js";
import { toPhoneReachableUrl } from "./lan.js";
import { seenReceiptId } from "./session/envelope.js";
import {
  interruptDefaultEnabled,
  isInterruptBody,
  steeredReceiptBody,
  steeredReceiptId,
} from "./session/interrupt_policy.js";
import { Box, Container, Image, Text } from "@earendil-works/pi-tui";
import {
  ext,
  type RemoteState,
  type RelayConnectivity,
  type ExtensionState,
  type WireContextUsage,
  type FullSdkModel,
  type ReceivedImageDetails,
  type BufferMsg,
  type PendingSteer,
  type PendingFollowUp,
  type HeldUserMessage,
  type AndroidQueuedItem,
  type MeshEnvelope,
} from "./extension-state.js";
import {
  registerShowImageTool,
  registerShowFileTool,
  flushPendingReceivedImagePreviews,
  emitReceivedImagePreviews,
  shouldDeferReceivedImagePreview,
  filterReceivedImageMessagesFromContext,
  contentFromUserMessage,
  type ReceivedImagePreviewDelivery,
  type ImagePipelineDeps,
} from "./images/pipeline.js";
import {
  cmdCreate, cmdRemove, cmdDaemonsList, cmdDaemonStatus, cmdDaemonStart,
  cmdDaemonStop, cmdDaemonRestart, cmdDaemonSend, cmdCron, cmdInstall,
  cmdUninstall, cmdDoctor,
} from "./commands/fleet.js";
import { enrichToolArgs, stringifyContent, stringifyToolResult } from "./tools/format.js";
import { startGitRefresh, stopGitRefresh } from "./git/refresh.js";
// Preserve the public type export surface (these were `export type` in the monolith).
export type { RemoteState, RelayConnectivity } from "./extension-state.js";

// Registry callbacks are installed before any session controller is created.
ext.meshDelivery.setErrorHandler((message) => {
  console.error(message);
  _safeNotify(message, "error");
});

// ── State machine ─────────────────────────────────────────────────────────────
//
// Pre-2026-05-23: `idle` → `started` → `paired` (one owner at a time, gate-kept
// by `_appPeerId`/`_peerChannel` singletons). The transition to `paired` was
// what unblocked the app from sending application messages.
//
// Now: `idle` → `started`. The `paired` state is a derived metric
// (`ext.activePeers.size > 0`) — N owners can be connected at once, each with
// its own `PlainPeerChannel` in `ext.activePeers`. Plan/24 W2D ("multi-channel
// broadcast"): pairing a second device no longer disconnects the first, and
// every connected owner receives the same agent stream in parallel.



/** Relay connectivity as seen by an RPC client (Cockpit). Derived from
 *  `ext.state` + `ext.relay`: "disconnected" = relay off (idle); "connected" = live
 *  WS; "reconnecting" = was on, WS dropped, retrying. Surfaced via the
 *  `remote-pi:relay-state` custom message (see `_emitRelayState`). */

/** Last `RelayConnectivity` emitted, for change-dedup. Starts "disconnected"
 *  (the process boots with the relay down). */

/**
 * Owners currently connected via the relay. Key = app peer pubkey (Ed25519,
 * base64 standard); value = the dedicated PlainPeerChannel routing messages
 * to/from that owner.
 *
 * Operational notes:
 *   - Adding/removing entries is exclusively in `_attachPeerChannel` and
 *     `_detachPeerChannel` (or `_goIdle` for the bulk teardown). Don't mutate
 *     directly elsewhere — those helpers keep the footer/log/state in sync.
 *   - `paired` UX state is `ext.activePeers.size > 0`. The footer and the
 *     `/remote-pi status` output both derive from this.
 */


// Plan/114 — hard cap on a raw image file the agent may push to the user via
// `show_image`. Bounds the inline base64 payload on the wire (double-base64
// ≈ +77%). Server-side resize (sharp) + a binary relay channel are deferred
// follow-ups; until then oversized files are rejected with a clear message.

// Plan/126 — hard caps on raw DOCUMENT files the agent may push to the user via
// `show_file` (markdown / text / code / html / pdf). Text-y kinds are bounded
// small (exceeding 1 MiB is unusual and a 1 MiB single text blob janks the
// viewer); PDFs are allowed larger but pay the same double-base64 wire tax
// (risk #1). As with `show_image`, no server-side resize/transcode in the MVP.


// Plan/28 Wave D.1: `thinking` published alongside `model` so the app's
// Quick Actions sheet hydrates the thinking segmented control on first
// open instead of starting null. The SDK fires `thinking_level_select`
// on every change (initial load + user toggle), mirrored to room_meta
// the same way model is — apps subscribe to one channel for both.
/** Context-window fill the Pi-extension publishes as `room_meta.context_usage`
 *  (opaque to the relay — the app parses it). Mirrors the `WireGitStatus` passthrough. */


// ── Plan/109 — one-shot model override (per-message model send) ───────────────
// When an app sends a user_message with `model: {provider,id}`, we switch the
// LIVE session model, inject the message, then revert on turn_end. The default
// model is never persisted (setModel is live-only). The temp model PROPAGATES
// to room_meta (and the app header) for the turn, then reverts — the earlier
// display-freeze was removed so the user can see which model runs the message
// (flicker on other subscribed devices is accepted).
// The SDK's full Model shape (what `ExtensionAPI.setModel` expects). Handlers'
// registry/ctx expose a narrow `SdkModelLike`; the runtime objects are real
// Models, so we bridge with a cast at the setModel call sites.

// ── Agent-network session (plano 19) ──────────────────────────────────────────
// MeshNode owns both the local UDS mesh (SessionPeer) and the optional
// cross-PC relay bridge (BrokerRemote + PiForwardClient). The bridge is
// attached via `ext.meshNode.attachBridge()` once the relay WS is up and this
// Pi is the leader; MeshNode re-attaches it across UDS failovers.
// Invalidates an in-flight MeshNode.connect() before it can publish globally.
// Set true by `session_shutdown`. Connecting is async, so shutdown can land
// while `_cmdRoot` has not published either candidate yet. `ext.disposed` blocks
// the outgoing continuation until a same-module `session_start` rearms it;
// relay/mesh generations below permanently distinguish the old candidates from
// that replacement lifecycle even after `ext.disposed` becomes false again.
// True once the auto-init has run on the first session_start for this
// process. Prevents re-running on session replacements (those re-init via
// the ext.disposed re-arm path above). The session_start handler below auto-starts
// remote-pi for ANY session whose local config has auto_start_relay (default
// true) — interactive AND daemon — instead of only REMOTE_PI_DAEMON=1.

// Cached state of global pairings (`peers.json`). Pairing is per-machine, so a
// device paired in any Pi process is paired everywhere. Refreshed on boot,
// after addPeer (handle_pair_request), and after removePeer (revoke).

/** Reads peers.json and updates the global-pairings cache + footer. Fire and
 *  forget; failures keep the previous cached value. */
export function _refreshPairingsCache(): void {
  void listPeers()
    .then((peers) => {
      ext.hasGlobalPairings = peers.length > 0;
      _refreshFooter();
    })
    .catch(() => { /* keep prior cached value */ });
}

const HEADLESS_SUPERVISOR_SYNC_MS = 10_000;
const SUPERVISOR_DEBOUNCE_MS = 300;
const REMOTE_SHUTDOWN_TIMEOUT_MS = 15_000;

function _isInteractiveHost(): boolean {
  return process.env["REMOTE_PI_DAEMON"] !== "1";
}

function _resolveSelfPeerKind(local: { room_id?: string }): PeerKind {
  if (process.env["REMOTE_PI_DAEMON"] !== "1") return "interactive";
  const envKind = process.env["REMOTE_PI_DAEMON_KIND"];
  if (envKind === "device" || local.room_id === DEVICE_ROOM) return "device";
  if (envKind === "transient") return "headless";
  return "daemon";
}

function _currentPeerModelLabel(): string | undefined {
  const model = ext.currentModel?.trim();
  if (!model) return undefined;
  const label = ext.currentProvider ? `${ext.currentProvider}/${model}` : model;
  return label.length <= MAX_MODEL_LENGTH ? label : model.slice(0, MAX_MODEL_LENGTH);
}

function _notifyMeshUiListeners(): void {
  for (const listener of [...ext.uiStateListeners]) {
    try { listener(); } catch { /* observer error never breaks runtime */ }
  }
}

function _stopHeadlessSyncTimers(): void {
  if (ext.headlessRefreshTimer !== null) {
    clearInterval(ext.headlessRefreshTimer);
    ext.headlessRefreshTimer = null;
  }
  if (ext.supervisorDebounceTimer !== null) {
    clearTimeout(ext.supervisorDebounceTimer);
    ext.supervisorDebounceTimer = null;
  }
}

function _prunePendingHeadlessSpawns(): void {
  if (ext.pendingHeadlessSpawns.size === 0) return;
  const now = Date.now();
  const knownAddresses = new Set(ext.peersDetailed.map((p) => p.address));
  const knownCwds = new Set<string>();
  for (const p of ext.peersDetailed) {
    if (!p.pc && p.cwd) knownCwds.add(normalizeMatchPath(p.cwd));
  }
  for (const d of ext.supervisorDaemons) {
    if (d.cwd) knownCwds.add(normalizeMatchPath(d.cwd));
  }
  for (const [key, spawn] of ext.pendingHeadlessSpawns) {
    if (
      now - spawn.startedAt > 30_000 ||
      knownAddresses.has(spawn.address) ||
      knownCwds.has(normalizeMatchPath(spawn.cwd))
    ) {
      ext.pendingHeadlessSpawns.delete(key);
    }
  }
}

function _buildLiveMeshSnapshot(cwdOverride?: string): MeshSnapshot {
  const cwd = cwdOverride ?? ext.myRoomMeta?.cwd ?? process.cwd();
  const relayState: MeshSnapshot["session"]["relayState"] =
    ext.state === "idle" ? "off" : _anyPeerActive() ? "paired" : "waiting";
  return buildMeshSnapshot({
    session: {
      address: ext.meshNode?.address() ?? null,
      name: ext.meshNode?.name() ?? null,
      cwd,
      role: ext.meshNode ? ext.meshNode.currentRole() : "offline",
      model: ext.currentModel ?? null,
      provider: ext.currentProvider ?? null,
      busy: ext.agentRunActive,
      relayState,
      relayUrl: ext.relayUrl ?? null,
      attachedOwners: ext.activePeers.size,
      sessionName: ext.sessionName,
      isDaemon: process.env["REMOTE_PI_DAEMON"] === "1",
    },
    peers: ext.peersDetailed,
    daemons: ext.supervisorDaemons,
    supervisorOnline: ext.supervisorOnline,
    pendingSpawns: ext.pendingHeadlessSpawns,
    delegations: ext.delegations.list(),
  });
}

function _syncHeadlessRefreshTimer(): void {
  if (!_isInteractiveHost() || ext.disposed) {
    _stopHeadlessSyncTimers();
    return;
  }
  const hasLiveMeshOrSpawns = ext.meshNode !== null || ext.pendingHeadlessSpawns.size > 0;
  if (!hasLiveMeshOrSpawns) {
    _stopHeadlessSyncTimers();
    return;
  }
  const summary = _buildLiveMeshSnapshot().summary;
  const needsSync =
    summary.headlessTotal > 0 ||
    summary.deviceError > 0 ||
    ext.pendingHeadlessSpawns.size > 0;
  if (needsSync && ext.headlessRefreshTimer === null) {
    const timer = setInterval(() => {
      void _refreshSupervisorSnapshot();
    }, HEADLESS_SUPERVISOR_SYNC_MS);
    timer.unref?.();
    ext.headlessRefreshTimer = timer;
  } else if (!needsSync && ext.headlessRefreshTimer !== null) {
    clearInterval(ext.headlessRefreshTimer);
    ext.headlessRefreshTimer = null;
  }
}

function _onMeshUiDataChanged(ctx?: { ui?: { setStatus?: unknown; setTitle?: unknown } } | null): void {
  _prunePendingHeadlessSpawns();
  _syncHeadlessRefreshTimer();
  _refreshFooter(ctx);
  _notifyMeshUiListeners();
}

function _ensureDelegationFooterWiring(): void {
  if (ext.delegationFooterUnsub) return;
  ext.delegationFooterUnsub = ext.delegations.onChange(() => {
    _onMeshUiDataChanged();
  });
}

async function _refreshSupervisorSnapshot(
  ctx?: { ui?: { setStatus?: unknown; setTitle?: unknown } } | null,
): Promise<void> {
  if (!_isInteractiveHost() || ext.disposed) return;
  try {
    const data = await callSupervisor({ op: "list" });
    if (ext.disposed) return;
    ext.supervisorOnline = true;
    ext.supervisorDaemons = Array.isArray(data?.daemons) ? data.daemons : [];
    _onMeshUiDataChanged(ctx);
  } catch (err) {
    if (ext.disposed) return;
    if (err instanceof SupervisorOfflineError) {
      ext.supervisorOnline = false;
      ext.supervisorDaemons = [];
    } else {
      // Unexpected failure (e.g. reply timeout on a wedged supervisor): mark
      // unreachable so the inspector does not present stale data as fresh.
      ext.supervisorOnline = false;
    }
    _onMeshUiDataChanged(ctx);
  }
}

function _scheduleSupervisorRefresh(
  ctx?: { ui?: { setStatus?: unknown; setTitle?: unknown } } | null,
): void {
  if (!_isInteractiveHost() || ext.disposed) return;
  if (ext.supervisorDebounceTimer !== null) clearTimeout(ext.supervisorDebounceTimer);
  const timer = setTimeout(() => {
    ext.supervisorDebounceTimer = null;
    void _refreshSupervisorSnapshot(ctx);
  }, SUPERVISOR_DEBOUNCE_MS);
  timer.unref?.();
  ext.supervisorDebounceTimer = timer;
}

function _parseDetailedPeersFromReply(body: {
  peers?: unknown;
  peers_detailed?: unknown;
} | null): { peers: string[]; detailed: PeerInfo[] } | null {
  if (!body || !Array.isArray(body.peers)) return null;
  const peers = body.peers.filter((p): p is string => typeof p === "string");
  if (Array.isArray(body.peers_detailed)) {
    const detailed: PeerInfo[] = [];
    for (const raw of body.peers_detailed) {
      if (!raw || typeof raw !== "object") continue;
      const p = raw as Record<string, unknown>;
      if (typeof p["address"] !== "string" || typeof p["name"] !== "string") continue;
      const cwd = typeof p["cwd"] === "string" ? p["cwd"] : "";
      const info: PeerInfo = {
        cwd,
        name: p["name"],
        address: p["address"],
        ...(typeof p["pc"] === "string" && p["pc"] ? { pc: p["pc"] } : {}),
        ...(isValidPeerKind(p["kind"]) ? { kind: p["kind"] } : {}),
        ...(typeof p["busy"] === "boolean" ? { busy: p["busy"] } : {}),
        ...(isValidPeerModel(p["model"]) ? { model: p["model"] } : {}),
        ...(typeof p["interrupt"] === "boolean" ? { interrupt: p["interrupt"] } : {}),
      };
      detailed.push(info);
    }
    return { peers, detailed };
  }
  // Fallback for an older broker without `peers_detailed`.
  const detailed: PeerInfo[] = peers.map((address) => {
    const at = address.lastIndexOf("@");
    const name = at >= 0 && at < address.length - 1 ? address.slice(at + 1) : address;
    const cwd = at > 0 ? address.slice(0, at) : "";
    return { cwd, name, address };
  });
  return { peers, detailed };
}

function _applyPeerUpdatedEvent(
  body: Record<string, unknown>,
  ctx?: Pick<ExtensionContext, "ui"> | null,
): void {
  const address = typeof body["address"] === "string"
    ? body["address"]
    : (typeof body["name"] === "string" ? body["name"] : null);
  if (!address) return;
  const idx = ext.peersDetailed.findIndex((p) => p.address === address);
  if (idx < 0) return;
  const prev = ext.peersDetailed[idx]!;
  const next: PeerInfo = {
    ...prev,
    ...(isValidPeerKind(body["kind"]) ? { kind: body["kind"] } : {}),
    ...(typeof body["busy"] === "boolean" ? { busy: body["busy"] } : {}),
    ...(isValidPeerModel(body["model"]) ? { model: body["model"] } : {}),
  };
  if (body["model"] === undefined) delete next.model;
  ext.peersDetailed = [
    ...ext.peersDetailed.slice(0, idx),
    next,
    ...ext.peersDetailed.slice(idx + 1),
  ];
  _onMeshUiDataChanged(ctx);
}

/** Re-queries the broker for the authoritative peer list + detailed metadata.
 *  The broker's map is the source of truth — incremental +1/-1 counters drift
 *  after failover, lost `peer_left` broadcasts (e.g., leader leaves), or any
 *  dropped event. Called on every `peer_joined`/`peer_left` and once on join.
 *  Returns a promise for callers that await a manual refresh. */
function _refreshSessionPeerCount(
  peer: MeshNode,
  ctx?: Pick<ExtensionContext, "ui"> | null,
  notifySiblings = false,
): Promise<void> {
  return peer.request("broker", { type: "list_peers" }, 2000)
    .then((reply) => {
      if (ext.meshNode !== peer) return;
      const parsed = _parseDetailedPeersFromReply(
        reply.body as { peers?: unknown; peers_detailed?: unknown } | null,
      );
      if (!parsed) return;
      ext.sessionPeerCount = parsed.peers.length;
      ext.peersDetailed = parsed.detailed;
      if (notifySiblings) {
        const local = parsed.detailed
          .filter((p) => !p.pc)
          .map((p) => p.address);
        peer.onLocalPeersChanged(local);
      }
      _onMeshUiDataChanged(ctx);
    })
    .catch(() => { /* older broker without list_peers — keep prior count */ });
}

/** Friendly model name for room_meta (plano 18). undefined when SDK has none yet. */
function _currentModelName(): string | undefined {
  return ext.currentModel;
}

/**
 * Cache the active model name and fan it out to subscribed apps via a
 * `room_meta_update`. The relay push is a no-op when the room isn't up yet —
 * the next `room_meta` hello carries the cached value instead. Shared by the
 * `model_select` event and the connect/turn-start seeding, so a daemon that
 * just runs its DEFAULT model still reports it: `model_select` only fires on an
 * explicit set/cycle (never on settings load), so default-model daemons would
 * otherwise never surface their model.
 */
function _setCurrentModel(name: string, provider?: string | null): void {
  // PR #67 review — a model switch invalidates the cached context usage:
  // its tokens/contextWindow describe the PREVIOUS model. Drop it (cache
  // AND wire — `context_usage: null` rides the same Option<Option> clear
  // semantics as `git` on the relay) so apps never label the new model
  // with the old window (`new-model · 200k`) until the first response on
  // the new model publishes fresh usage.
  const modelChanged =
    ext.currentModel !== undefined && ext.currentModel !== name;
  // Plan/156 — plan usage is ACCOUNT-scoped (per provider subscription),
  // so unlike context_usage it survives a model switch within the same
  // provider and is tombstoned only when the PROVIDER changes (a different
  // account may be behind it). `provider === undefined` = unknown, preserve.
  const providerChanged =
    typeof provider === "string" &&
    ext.currentProvider !== null &&
    ext.currentProvider !== provider;
  if (typeof provider === "string") ext.currentProvider = provider;
  ext.currentModel = name;
  if (ext.myRoomMeta) {
    const next = { ...ext.myRoomMeta, model: name };
    // Plan/161 — cache the provider slug next to the model so the hello
    // replay carries it and the app can group by provider. Only a known
    // non-empty provider overwrites; undefined = unknown, preserve.
    if (typeof provider === "string" && provider) next.provider = provider;
    if (modelChanged) delete next.context_usage;
    if (providerChanged) {
      delete next.plan_usage;
      // PR #89 review — also drop the cached payload: the dedupe in
      // `_voidMaybePublishPlanUsage` compares against it, so keeping it
      // would absorb an unchanged-but-fresh result after returning to
      // this provider and leave the header empty until a quota window
      // moved. Null forces a real republish on the next probe.
      ext.planUsageLastPayload = null;
    }
    ext.myRoomMeta = next;
  }
  if (ext.relay && ext.myRoomId) {
    const meta: Record<string, unknown> = { model: name };
    // Plan/161 — the provider rides every model update (same semantics as
    // `model`: present = set). The relay absorbs unchanged fields, so a
    // steady provider adds no broadcast churn.
    if (typeof provider === "string" && provider) meta["provider"] = provider;
    if (modelChanged) meta["context_usage"] = null;
    if (providerChanged) meta["plan_usage"] = null;
    ext.relay.sendControl({
      type: "room_meta_update",
      room_id: ext.myRoomId,
      meta,
    });
  }
  // Plan/156 — a provider change may make the room plan-usage-eligible
  // (or clear eligibility); re-probe right away. Force so the new
  // provider's quota lands without waiting for a turn boundary.
  if (providerChanged || (typeof provider === "string" && !ext.planUsageLastPayload)) {
    _voidMaybePublishPlanUsage({ force: providerChanged });
  }
  // Plan/180 — keep the broker's peer metadata in sync when the model changes.
  ext.meshNode?.updateMeta({ model: _currentPeerModelLabel() ?? null });
  _notifyMeshUiListeners();
}

/**
 * Plan/32: publish the `working` flag as room_meta (raw, no debounce — the
 * app debounces). Same shape as model/thinking updates. Used by turn_start/end
 * AND by the compaction handlers: `compact()` doesn't run a turn (it
 * disconnects the agent + aborts, emitting compaction_start, NOT turn_start),
 * so room_meta.working must be bracketed manually around compaction.
 */
function _publishWorking(working: boolean): void {
  if (ext.myRoomMeta) ext.myRoomMeta = { ...ext.myRoomMeta, working };
  if (ext.relay && ext.myRoomId) {
    ext.relay.sendControl({ type: "room_meta_update", room_id: ext.myRoomId, meta: { working } });
  }
}

/** Publish the latest provider failure as room state so Home can color the
 *  session red even when no chat is attached. Transition-only: ordinary turns
 *  must not pay for a redundant provider_error=false control frame. */
function _publishProviderError(providerError: boolean): void {
  const previous = ext.myRoomMeta?.provider_error ?? false;
  if (previous === providerError) return;
  if (ext.myRoomMeta) ext.myRoomMeta = { ...ext.myRoomMeta, provider_error: providerError };
  if (ext.relay && ext.myRoomId) {
    ext.relay.sendControl({
      type: "room_meta_update",
      room_id: ext.myRoomId,
      meta: { provider_error: providerError },
    });
  }
}

/**
 * Plan/134: publish the `waiting_for_input` flag as room_meta — true while a
 * blocking user-facing `ctx.ui` prompt is open (pi 0.84.4 `ui_prompt_start`/
 * `ui_prompt_end`; covers pi-ask's ask_user AND any foreign extension's
 * confirm/select/input/editor/custom). Raw, no debounce — the app debounces
 * (same decision as plan/32 Q4).
 *
 * Independent of `working`: during a prompt the turn is still "open" from
 * `turn_start`'s perspective, so `working` is NOT touched here — the app
 * derives the tri-state `waiting_for_input ? waiting : (working ? working :
 * idle)`. `kind`/`title` are for the log only; they never ride the wire (the
 * relay treats the field as opaque, like `working`).
 */
/**
 * Plan/137 — the two OR-ed sources behind `waiting_for_input`. The SDK's
 * `ui_prompt_start/end` (plan/134) covers every blocking ctx.ui prompt on
 * pi ≥ 0.84.4; the ask bridge's active-flow signal (hook wired at bridge
 * creation) covers pi-ask flows on older SDKs and doubles as belt-and-
 * suspenders. Separate booleans so one source's falling edge can't clear a
 * prompt the other source still holds open.
 */
function _setWaitingSdkInput(waiting: boolean, kind?: string, title?: string): void {
  ext.waitingSdkInput = waiting;
  _publishWaitingForUser(ext.waitingSdkInput || ext.waitingBridgeFlow, kind, title);
}

export function _setWaitingBridgeFlow(active: boolean): void {
  ext.waitingBridgeFlow = active;
  _publishWaitingForUser(ext.waitingSdkInput || ext.waitingBridgeFlow, "ask_flow");
}

/**
 * Plan/100/137 — (re)bind the pi-ask bridge for THIS pi instance, always with
 * the waiting_for_input fallback hook wired. Two callers: the extension
 * factory (fresh module) and the `session_start` rebind (module-reusing hosts
 * whose `session_shutdown` disposed the bridge). PR #59 review #2: the rebind
 * must go through the SAME construction as the factory — a bare
 * `createExtensionUiBridge(pi, _broadcastToActive)` there silently dropped
 * `onActiveFlowsChanged`, so after the first session replacement pis without
 * `ui_prompt_*` events stopped publishing `waiting_for_input` entirely.
 *
 * Disposes any prior bridge first so a rebind can't leak subscriptions or
 * double-send; the dispose fires the OLD bridge's hook with `false`, so the
 * flag reset below runs first — a rebind must not inherit a stale true from
 * its predecessor (nor publish a spurious false after the reset helper did).
 */
export function _recreateExtensionUiBridge(pi: ExtensionAPI): void {
  ext.extensionUiBridge?.dispose();
  ext.waitingBridgeFlow = false;
  ext.extensionUiBridge = createExtensionUiBridge(pi, _broadcastToActive, {
    onActiveFlowsChanged: (active) => _setWaitingBridgeFlow(active),
    onFlowLifecycle: _fanoutAskNotice,
  });
}

/** Plan/170 — fan a pending-ask hint to the `device` daemon over the UDS
 *  mesh so the phone's always-on home-base channel (the `device` room)
 * learns about an ask flow in THIS session even while the app is attached
 * elsewhere / backgrounded. Best-effort BY CONTRACT: the ask itself (TUI
 * dialog + session-room extension_ui_request bridge) must never depend on
 * the fanout — failures log and vanish.
 *
 * Skipped when this session has no App↔Pi room (`ext.myRoomId` null — not
 * joined), IS the device room (self-fanout is a loop), or the mesh is down
 * (no device daemon route; the phone already shows the plan/168 offline
 * affordance in that state). */
const ASK_NOTICE_TIMEOUT_MS = 5_000;
export function _fanoutAskNotice(e: FlowLifecycleEvent): void {
  const roomId = ext.myRoomId;
  if (!roomId || roomId === DEVICE_ROOM) return;
  const node = ext.meshNode;
  if (!node) return;
  const ctrl: RpControlRequest["$rp_control"] = {
    op: "ask_notice",
    open: e.phase === "open",
    room_id: roomId,
    flow_id: e.flowId,
    ...(e.title ? { title: e.title } : {}),
    ...(e.questionCount > 0 ? { question_count: e.questionCount } : {}),
  };
  // Plan/171 — audit trail in the asking session's ext log: the daemon's
  // receipt (ledger seq of the broadcast frame + owners reached), its typed
  // refusal, or a transport failure. One line per outcome, nothing on the
  // happy path beyond it.
  const tag = `open=${ctrl.open} flow=${ctrl.flow_id}`;
  node
    .peer()
    .request("device", { $rp_control: ctrl }, ASK_NOTICE_TIMEOUT_MS)
    .then((reply: unknown) => {
      const result = (reply as {
        body?: { rp_control_result?: { ok?: boolean; seq?: number; recipients?: number; error?: string } };
      } | null)?.body?.rp_control_result;
      if (result?.ok) {
        // Plan/171 (ai-review #120 r2) — ok WITHOUT a ledger seq means the
        // frame went out unstamped (no started session to journal it). Mark
        // it explicitly so `seq=-` is never misread as a stamped seq.
        const unstamped = result.seq === undefined || result.seq === null;
        _relayLog(
          roomId,
          "ask_notice sent",
          `${tag} seq=${result.seq ?? "-"} recipients=${result.recipients ?? "-"}${unstamped ? " unstamped" : ""}`,
        );
      } else {
        _relayLog(roomId, "ask_notice refused", `${tag} reason=${JSON.stringify(result?.error ?? "no result")}`);
      }
    })
    .catch((err: unknown) => {
      console.warn(
        `[remote-pi] ask_notice fanout (${e.phase}) failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      _relayLog(
        roomId,
        "ask_notice failed",
        `${tag} error=${JSON.stringify(err instanceof Error ? err.message : String(err))}`,
      );
    });
}

/** Plan/190 — what the dialog mirror may read and do. Live reads on purpose:
 *  the mirror must see the relay and owner state when a dialog opens, not
 *  when the hook was installed. */
function _uiMirrorHost(): UiMirrorHost {
  return {
    armed: () => ext.state !== "idle",
    ownersAttached: () => ext.activePeers.size,
    broadcast: (msg) => { _broadcastToActive(msg); },
    unattendedMs: () => ext.uiMirrorUnattendedMs,
  };
}

/** Plan/190 — the mirror's effect on room state.
 *
 *  - `waiting_for_input` is published on open (the SDK reports a nested
 *    prompt only through its outer one) and released when the last mirrored
 *    prompt settles. Releasing it here is what keeps a headless session from
 *    showing "waiting" forever: there the local dialog never settles.
 *  - Plan/170's device-room fan-out fires per prompt, so a phone that is not
 *    viewing this session still learns that it is being asked something. */
function _uiMirrorHooks(): UiMirrorHooks {
  const lifecycle = (phase: "open" | "close", e: MirroredPromptEvent): void => {
    _fanoutAskNotice({
      phase,
      flowId: e.id,
      toolCallId: null,
      title: e.title,
      questionCount: 1,
    });
  };
  return {
    onOpen: (e) => {
      _setWaitingSdkInput(true, e.kind, e.title);
      lifecycle("open", e);
    },
    onSettled: (e: { winner: PromptWinner } & MirroredPromptEvent) => {
      if (!ext.uiMirror?.hasPending()) _setWaitingSdkInput(false);
      lifecycle("close", e);
    },
    // R4 — nobody could see the dialog. Say so where somebody will read it:
    // stderr (the supervisor log) and the local UI (terminal / RPC host).
    onUnattended: (e) => {
      const message =
        `[remote-pi] "${e.title}" (${e.kind}) was cancelled automatically after ${Math.round(e.waitedMs / 1000)}s: ` +
        "no app was connected and this session has no terminal to show the dialog.";
      console.error(message);
      _safeNotify(`${message} Run the step again to be asked.`, "error");
    },
    onInstallFailed: (reason) => {
      console.warn(
        `[remote-pi] dialog mirror not installed (${reason}): Pi dialogs stay local to this terminal.`,
      );
    },
  };
}

/** Plan/190 — hook the shared `ctx.ui` so every blocking dialog of every
 *  extension reaches the paired app (extension_ui_mirror.ts).
 *
 *  Idempotent per `ctx.ui` object. Pi builds a new one for every session and
 *  reload (ExtensionRunner.setUIContext) and emits session_start right after,
 *  so that is where a replacement is picked up. agent_start and turn_start
 *  repeat the call as belt-and-suspenders: a prompt can open before turn_start
 *  (an extension's before_agent_start hook does exactly that).
 *
 *  A ctx without a dialog-capable UI (print mode, the test mocks) installs
 *  nothing and leaves the current mirror alone. A stale ctx (its getters
 *  throw after a session replacement) is ignored the same way. */
export function _ensureUiMirror(ctx: unknown): UiMirror | null {
  let ui: unknown;
  let mode: unknown;
  let hasUI: unknown;
  try {
    const c = ctx as { ui?: unknown; mode?: unknown; hasUI?: unknown } | null | undefined;
    ui = c?.ui;
    mode = c?.mode;
    hasUI = c?.hasUI;
  } catch {
    return ext.uiMirror;
  }
  if (ui === null || (typeof ui !== "object" && typeof ui !== "function")) return ext.uiMirror;
  if (ext.uiMirror?.target === ui) return ext.uiMirror;
  const next = createUiMirror(ui, { mode, hasUI }, _uiMirrorHost(), _uiMirrorHooks());
  if (next && next !== ext.uiMirror) {
    ext.uiMirror?.dispose();
    ext.uiMirror = next;
  }
  return ext.uiMirror;
}

/** Plan/134/137 defensive reset — a session rebind, run end, or teardown kills
 *  any prompt that belonged to the replaced context. Clears BOTH sources so a
 *  stale true can't survive into the next hello/meta snapshot. */
function _resetWaitingForInput(): void {
  ext.waitingSdkInput = false;
  ext.waitingBridgeFlow = false;
  _publishWaitingForUser(false);
}

function _publishWaitingForUser(
  waiting: boolean,
  kind?: string,
  title?: string,
): void {
  const prev = ext.myRoomMeta?.waiting_for_input ?? false;
  // Log-only enrichment (acceptance: "kind/title logged") — the blocking
  // dialog is already visible in the host UI, so we never notify there.
  // Plan/190: rising edge only. The dialog mirror publishes the same opening
  // a microtask before the SDK's ui_prompt_start; one line per prompt.
  if (waiting && !prev) {
    console.log(`[remote-pi] ui_prompt_start (kind=${kind ?? "?"}${title ? `, title=${JSON.stringify(title)}` : ""}) — publishing waiting_for_input=true`);
  }
  if (ext.myRoomMeta) ext.myRoomMeta = { ...ext.myRoomMeta, waiting_for_input: waiting };
  if (ext.relay && ext.myRoomId) {
    ext.relay.sendControl({ type: "room_meta_update", room_id: ext.myRoomId, meta: { waiting_for_input: waiting } });
  }
  // PR #58 review fix — RPC clients (Cockpit) never see `ui_prompt_start/`
  // `end`: `--mode rpc` subscribes to AgentSession events, and those are
  // ExtensionRunner events (verified empirically on pi 0.84.4). Custom
  // messages DO reach the RPC stream (`message_start` role=custom — the
  // `remote-pi:relay-state` channel), so mirror the transition there.
  // Transitions only: entries persist in the session transcript, and the
  // relay-side publish above already fires on every call (the relay absorbs
  // identical patches).
  if (waiting !== prev) {
    try {
      ext.pi?.sendMessage({
        customType: "remote-pi:ui-prompt",
        content: waiting
          ? `Waiting for your input${title ? ` (${title})` : ""}`
          : "Prompt answered",
        details: {
          waiting,
          ...(kind ? { kind } : {}),
          ...(title ? { title } : {}),
        },
        display: false,
      }, { triggerTurn: false });
    } catch {
      // ext.pi stale (session replaced) or runtime not yet bound — same
      // discipline as _emitRelayState (upstream #55): swallow, the next
      // transition re-emits.
    }
  }
}

/**
 * Publish live context-window usage as `room_meta.context_usage` (opaque blob
 * — the relay forwards it verbatim, the app parses tokens/contextWindow/percent).
 * Same shape as the model/thinking/working/git updates.
 */
function _publishContextUsage(usage: WireContextUsage): void {
  if (ext.myRoomMeta) ext.myRoomMeta = { ...ext.myRoomMeta, context_usage: usage };
  if (ext.relay && ext.myRoomId) {
    ext.relay.sendControl({ type: "room_meta_update", room_id: ext.myRoomId, meta: { context_usage: usage } });
  }
}

/** Read the live context usage from the SDK (when known) and fan it out. No-op until the first response reports usage. */
function _refreshContextUsage(): void {
  const usage = ext.lastEventCtx?.getContextUsage?.();
  if (usage) _publishContextUsage(usage);
}

/** Plan/156 — one probe per 5 min minimum; the idle refresh timer ticks at 10. */
const PLAN_USAGE_MIN_INTERVAL_MS = 5 * 60_000;
const PLAN_USAGE_TIMER_MS = 10 * 60_000;

/**
 * Plan/156 — publish the provider subscription usage as opaque
 * `room_meta.plan_usage` (relay forwards verbatim; the app paints it on the
 * model-grouped Home header). Tombstone rule: account-scoped, cleared only
 * on a provider change (see _setCurrentModel).
 */
function _publishPlanUsage(usage: PlanUsage): void {
  if (ext.myRoomMeta) ext.myRoomMeta = { ...ext.myRoomMeta, plan_usage: usage };
  if (ext.relay && ext.myRoomId) {
    ext.relay.sendControl({ type: "room_meta_update", room_id: ext.myRoomId, meta: { plan_usage: usage } });
  }
}

/** Display-identical payloads (provider/plan + per-window label/percent/
 * resetAt + reset-card counts) — republishing those would only churn the
 * relay for a fetchedAt. */
function _samePlanUsage(a: PlanUsage | null, b: PlanUsage | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.provider !== b.provider || a.plan !== b.plan || a.windows.length !== b.windows.length) return false;
  if (!a.windows.every((w, i) => {
    const o = b.windows[i]!;
    return w.label === o.label && w.percent === o.percent && w.resetAt === o.resetAt;
  })) return false;
  // Plan/157 — card counts drive the app's 🔄×N chip; count changes must
  // republish (a used or newly granted card is user-visible). Expiry
  // strings stay decoration — comparing them would churn.
  const cardCount = (u: PlanUsage) =>
    u.resetCards ? `${u.resetCards.fiveHour.count}/${u.resetCards.week.count}` : "";
  return cardCount(a) === cardCount(b);
}

/** Lazily start the 10-min plan-usage refresh timer on first eligibility.
 * unref'd so it can never hold the host process open on exit. */
function _ensurePlanUsageTimer(): void {
  if (ext.planUsageTimer !== null || ext.disposed) return;
  ext.planUsageTimer = setInterval(() => {
    if (ext.disposed) {
      _stopPlanUsageTimer();
      return;
    }
    _voidMaybePublishPlanUsage();
  }, PLAN_USAGE_TIMER_MS);
  ext.planUsageTimer.unref?.();
}

export function _stopPlanUsageTimer(): void {
  if (ext.planUsageTimer !== null) {
    clearInterval(ext.planUsageTimer);
    ext.planUsageTimer = null;
  }
}

/**
 * Plan/156 — probe the current provider's subscription usage and publish it.
 * Best-effort by design: every failure (no probe for the provider, no key on
 * disk, network/API error) is swallowed — quota is decoration and must never
 * become a red session state. Throttled to one probe per 5 min; triggered by
 * room connect, model/provider select, agent_end, and the refresh timer.
 */
export function _voidMaybePublishPlanUsage(opts?: { force?: boolean }): void {
  if (ext.disposed) return;
  const provider = ext.currentProvider;
  if (!provider) return;
  const probe = planUsageProbes[provider];
  if (!probe) return;
  // Room not up: nothing to publish to. The next connect / turn re-triggers.
  if (!ext.relay || !ext.myRoomId) return;
  const now = Date.now();
  if (!opts?.force && now - ext.planUsageLastPublishAt < PLAN_USAGE_MIN_INTERVAL_MS) return;
  if (ext.planUsageInFlight) return;
  ext.planUsageInFlight = true;
  _ensurePlanUsageTimer();
  // Capture WHO we probed: a model_select to another provider may land
  // while the fetch is in flight, and its result would describe another
  // account (PR #89 review). The publish gate below drops it.
  const probeProvider = provider;
  readProviderApiKey(provider)
    .then((key) => (key ? probe(key) : null))
    .then((usage) => {
      if (!usage || ext.disposed) return;
      // Provider switched mid-probe: the tombstone already cleared the
      // room — publishing now would resurrect the OLD account's quota
      // under the new provider with nothing to clear it later.
      if (ext.currentProvider !== probeProvider) return;
      ext.planUsageLastPublishAt = Date.now();
      // Refresh the cache either way (the hello seeds from it), but only
      // push a control frame when something the app renders changed.
      if (!_samePlanUsage(ext.planUsageLastPayload, usage)) _publishPlanUsage(usage);
      ext.planUsageLastPayload = usage;
    })
    .catch(() => {
      /* best-effort: quota outages must never surface as errors */
    })
    .finally(() => {
      ext.planUsageInFlight = false;
    });
}

/**
 * Plan/157 — redeem ONE z.ai quota reset card on explicit app request.
 *
 * CONSENT MODEL (hard rule, plan/157): this is the ONLY redemption path.
 * Nothing here is wired to timers, thresholds, or agent shell commands —
 * the frame arrives exclusively from the paired app after its confirm
 * dialog, and every failure is reported, never retried automatically
 * (requestId is one-shot; a re-attempt is a fresh user confirmation).
 *
 * Guards: single-flight (a racing double-tap must not burn two cards),
 * provider must be zai (redemption is provider-specific), key must be
 * configured. Replies plan_reset_card_result, then force-reprobes so the
 * header heals immediately (bypasses the 5-min throttle deliberately).
 */
async function handlePlanResetCard(
  sender: PlainPeerChannel,
  msg: ClientMessage & { type: "plan_reset_card_request" },
): Promise<void> {
  const reply = (ok: boolean, remaining: number, message: string | null) => {
    sender.send({
      type: "plan_reset_card_result",
      in_reply_to: msg.id,
      ok,
      kind: msg.kind,
      remaining,
      message,
    });
  };
  if (ext.planResetInFlight) {
    reply(false, 0, "a reset-card redemption is already in flight");
    return;
  }
  ext.planResetInFlight = true;
  try {
    if (ext.currentProvider !== "zai") {
      reply(false, 0, `reset cards unavailable for provider "${ext.currentProvider ?? "none"}"`);
      return;
    }
    const key = await readProviderApiKey("zai");
    if (!key) {
      reply(false, 0, "no z.ai API key configured");
      return;
    }
    const result = await redeemZaiResetCard(key, msg.kind);
    reply(result.ok, result.remaining, result.message);
    if (result.ok) {
      // Bump the throttle window so the forced probe actually fetches:
      // _voidMaybePublishPlanUsage's guard reads planUsageLastPublishAt.
      ext.planUsageLastPublishAt = 0;
      _voidMaybePublishPlanUsage({ force: true });
    }
  } finally {
    ext.planResetInFlight = false;
  }
}

/**
 * Plan/149 — push the session-slot counters (`room_meta.stats`) and persist
 * them into the rooms registry (the durable source the keeper serves while
 * the room is dark). Called ONLY at turn boundaries (agent_end): the plan
 * forbids per-message pushes. The registry upsert is best-effort — a room
 * that was never relay-registered has no entry and simply isn't
 * keeper-eligible yet.
 */
function _publishStats(): void {
  const stats: WireSessionStats = { turns: ext.statsTurns, user_msgs: ext.statsUserMsgs };
  if (ext.myRoomMeta) ext.myRoomMeta = { ...ext.myRoomMeta, stats };
  if (ext.relay && ext.myRoomId) {
    ext.relay.sendControl({ type: "room_meta_update", room_id: ext.myRoomId, meta: { stats } });
  }
  try {
    if (ext.myRoomId) upsertRoomMeta(ext.myRoomId, { stats });
  } catch { /* best-effort registry write */ }
}

/** Plan/149 — bump the user-message counter (message_end, role=user). No
 *  push: the value rides the next turn boundary ([_publishStats]). */
function _bumpStatsUserMsgs(): void {
  ext.statsUserMsgs += 1;
}

/**
 * Plan/149 — seed the session-slot state (gh_ref + counters) from the rooms
 * registry at relay-connect time. `pi --continue` in the same cwd is the
 * same ROOM, so the totals resume instead of restarting from zero. The
 * counters take the max(registry, current): current counts messages that
 * happened since the last persisted turn boundary (pre-connect turns in
 * this process) and must not be clobbered by the older registry value.
 * Returns the seeded ref for the hello roomMeta (null when none).
 */
function _seedSessionSlotFromRegistry(roomId: string): WireGhRef | null {
  let entry: RoomsRegistryEntry | null;
  try {
    entry = readRoomsRegistry().get(roomId) ?? null;
  } catch {
    entry = null;
  }
  if (!entry) return null;
  ext.statsTurns = Math.max(ext.statsTurns, entry.stats?.turns ?? 0);
  ext.statsUserMsgs = Math.max(ext.statsUserMsgs, entry.stats?.user_msgs ?? 0);
  return entry.ghRef ?? null;
}

/** Plan/149 — chat-scan suggestion hook (message_end for user + assistant
 *  rows). A credible mention becomes `room_meta.gh_suggestion` — visible in
 *  the app's sheet as a one-tap link, never auto-applied. Bare `#123` never
 *  matches (see ref_ingest). Pushed on change only; NOT persisted (ephemeral
 *  by design — a re-opened chat re-scans nothing, and stale suggestions die
 *  with the session). */
function _maybeSuggestRefFromText(text: string): void {
  if (!text) return;
  const found = scanTextForRefSuggestion(text);
  if (!found) return;
  if (!ext.myRoomMeta) return;
  if (sameRef(ext.myRoomMeta.gh_suggestion ?? null, found)) return;
  ext.myRoomMeta = { ...ext.myRoomMeta, gh_suggestion: found };
  if (ext.relay && ext.myRoomId) {
    ext.relay.sendControl({ type: "room_meta_update", room_id: ext.myRoomId, meta: { gh_suggestion: found } });
  }
}

/** Plan/149 — best-effort plain-text extraction from a message content
 *  (string or block array). Used only for the chat-scan suggester; a missing
 *  extractor path just yields "" (no suggestion), never an error. */
function _contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const block = raw as { type?: string; text?: unknown };
    if (block.type === "text" && typeof block.text === "string") out += block.text + "\n";
  }
  return out;
}

/**
 * Plan/132: publish the run-completion marker as `room_meta.run_done`
 * (opaque blob — the relay forwards it verbatim as a broadcast-only field,
 * never persisting it; the phone turns it into a local notification for
 * sessions the user toggled on).
 *
 * Deliberate differences from every other room_meta publisher:
 * - NOT cached into `ext.myRoomMeta` — it is an event, not state. The
 *   reconnect re-publish (`_republishRoomMeta`) must never replay a stale
 *   marker, or a reconnecting app would re-fire the completion notification.
 * - NOT gated on `_anyPeerActive()` / `currentTurnId` — a run started from
 *   the Pi terminal (no app-seeded turn id) still notifies: that's the
 *   "kicked off a long task on the PC, walked away" case. `turn_id` is
 *   null for those runs.
 * - Fires on `agent_end` (once per agent run), never on `turn_end` (which
 *   pulses per LLM call — see plan/36 §C).
 */
function _publishRunDone(turnId: string | null): void {
  if (ext.relay && ext.myRoomId) {
    ext.relay.sendControl({
      type: "room_meta_update",
      room_id: ext.myRoomId,
      meta: { run_done: { turn_id: turnId, ended_at: Date.now() } },
    });
  }
}

/**
 * Plan/32 hardening — re-publish the full cached room_meta (incl `working`)
 * right after a successful relay (re)connect.
 *
 * The reconnect `hello` only fans out to subscribers as a `room_announced` on
 * the FIRST conn for a room; and if the app was itself mid-reconnect at the
 * same instant (common since plan/114 reacts to network changes on BOTH the
 * app and the Pi), it can miss that announce. Its cached `working` then stays
 * stale for the whole turn — the Home session-list dot stays green even though
 * the agent is mid-turn. An explicit `room_meta_update` here re-syncs EVERY
 * subscriber regardless of announce timing. Idempotent: the relay dedups
 * no-op patches, and the app dedups unchanged room_meta too.
 */
function _republishRoomMeta(): void {
  if (!ext.relay || !ext.myRoomId || !ext.myRoomMeta) return;
  const meta: Record<string, unknown> = {
    working: ext.myRoomMeta.working ?? false,
    waiting_for_input: ext.myRoomMeta.waiting_for_input ?? false,
    provider_error: ext.myRoomMeta.provider_error ?? false,
  };
  if (ext.myRoomMeta.model) meta.model = ext.myRoomMeta.model;
  // Plan/161 — provider rides the re-sync so reconnecting apps re-group
  // even when they missed the model update that carried it.
  if (ext.myRoomMeta.provider) meta.provider = ext.myRoomMeta.provider;
  if (ext.myRoomMeta.thinking !== undefined) meta.thinking = ext.myRoomMeta.thinking;
  if (ext.myRoomMeta.git !== undefined) meta.git = ext.myRoomMeta.git;
  if (ext.myRoomMeta.context_usage !== undefined) meta.context_usage = ext.myRoomMeta.context_usage;
  // Plan/149 — re-sync the session-slot fields for apps that missed the
  // change while disconnected.
  if (ext.myRoomMeta.gh_ref !== undefined) meta.gh_ref = ext.myRoomMeta.gh_ref;
  if (ext.myRoomMeta.gh_suggestion !== undefined) meta.gh_suggestion = ext.myRoomMeta.gh_suggestion;
  if (ext.myRoomMeta.stats !== undefined) meta.stats = ext.myRoomMeta.stats;
  ext.relay.sendControl({ type: "room_meta_update", room_id: ext.myRoomId, meta });
}


/** Plan/189 (M6) — how many accepted message ids are remembered. The same
 *  bound as the transport's replay LRU (`SEEN_IDS_PER_PEER`), whose job for
 *  `user_message` this set took over. A send that comes again follows its
 *  first send by seconds or minutes (a lost echo, then the user's tap), and
 *  the set is NOT cleared on a session switch: what one session accepted must
 *  never run in the next, and a late replay must not run twice. */
const _HANDLED_MESSAGE_MAX = 2048;

/** Plan/189 (M6) — note an accepted message id with the steer flag its echo
 *  carried, newest last. The oldest ids go when the set grows past its bound. */
function _rememberHandledMessage(
  msg: ClientUserMessage,
  forceSteer: boolean,
): void {
  const ids = ext.handledMessageIds;
  ids.delete(msg.id);
  ids.set(msg.id, forceSteer || msg.streaming_behavior === "steer");
  while (ids.size > _HANDLED_MESSAGE_MAX) {
    const oldest = ids.keys().next();
    if (oldest.done) break;
    ids.delete(oldest.value);
  }
}

function _echoUserMessage(
  msg: ClientUserMessage,
  forceSteer = false,
  repeat = false,
): void {
  // Plan/178 — this is the one place every accepted app message passes
  // through, with its id. Note it, so that the row the SDK persists for it
  // can be given that id when history is served.
  //
  // Plan/189 (M6) — not for a repeat: the id was noted when it was accepted.
  // A second entry for it could link the id to a later user row that happens
  // to have the same text.
  if (repeat) {
    _broadcastUserMessage(msg, forceSteer);
    return;
  }
  trackOrigin(ext.messageOrigins, msg.id, msg.text);
  // Plan/189 (M6) — accepted. A send that repeats this id is confirmed again
  // and never handed to the SDK a second time.
  _rememberHandledMessage(msg, forceSteer);
  _broadcastUserMessage(msg, forceSteer);
}

/** The echo frame itself: what every owner renders for the message. */
function _broadcastUserMessage(msg: ClientUserMessage, forceSteer: boolean): void {
  // Plan/127 — echo the inbound streaming_behavior (steer | followUp) so
  // every owner renders the matching bubble. `forceSteer` (queued-message
  // drain) coerces to steer for back-compat.
  const echoBehavior = forceSteer ? "steer" : msg.streaming_behavior;
  _broadcastToActive({
    type: "user_message",
    id: msg.id,
    text: msg.text,
    ...(msg.images && msg.images.length > 0 ? { images: msg.images } : {}),
    ...(echoBehavior ? { streaming_behavior: echoBehavior } : {}),
    // Plan/109 — echo the one-shot override model so other owners see it.
    ...(msg.model ? { model: msg.model } : {}),
    // Plan/172 — Pi clock when the input was accepted. The app adopts it over
    // its optimistic send time so the whole transcript runs on ONE clock.
    ts: Date.now(),
  });
}

/** Review F3 — hands a held message over to its wake, once. `peek` asks
 *  whether it is still waiting (a Stop takes it out of the hold). */
type MessageTake = (() => boolean) & { peek: () => boolean };

async function _deliverImageUserMessage(
  sender: PlainPeerChannel | null,
  msg: ClientUserMessage,
  shouldSteer: boolean,
  echo = true,
  take?: MessageTake,
): Promise<void> {
  const previewDelivery: ReceivedImagePreviewDelivery =
    shouldSteer || ext.currentTurnId !== null || ext.myRoomMeta?.working === true
      ? "defer"
      : "immediate";
  const emitPreview = async () => {
    try {
      await emitReceivedImagePreviews(msg, previewDelivery);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`[remote-pi] failed emitting image preview id=${msg.id}: ${detail}`);
    }
  };
  if (previewDelivery === "immediate") {
    await emitPreview();
  } else {
    void emitPreview().finally(() => {
      if (!shouldDeferReceivedImagePreview()) flushPendingReceivedImagePreviews();
    });
  }

  // Review F3 — a Stop inside that await returned this message to the app.
  // It does not wake the agent after the abort.
  if (take && !take()) return;
  const previousTurnId = ext.currentTurnId;
  const seededTurnId = !shouldSteer || ext.currentTurnId === null;
  if (seededTurnId) ext.currentTurnId = msg.id;

  const wake = _wakeAgent(
    contentFromUserMessage(msg),
    `app user_message id=${msg.id} (+${msg.images?.length ?? 0} image)`,
    "steer",
  );
  if (!wake.ok) {
    if (seededTurnId) ext.currentTurnId = previousTurnId;
    // Review F2 — nothing ran: the id must not swallow a retry.
    ext.handledMessageIds.delete(msg.id);
    const error: ServerMessage = {
      type: "error",
      code: "internal_error",
      in_reply_to: msg.id,
      message: `Agent rejected incoming message: ${wake.detail}`,
    };
    // Plan/189 — a held message is flushed without its sender channel; its
    // owners are told over the broadcast path instead.
    if (sender) sender.send(error);
    else _broadcastToActive(error);
    return;
  }

  if (shouldSteer) _trackPendingSteer(msg.id, msg.text, (msg.images?.length ?? 0) > 0);
  if (echo) _echoUserMessage(msg, shouldSteer);
}

/** Plan/189 — hand ONE accepted app `user_message` to the SDK now. Text and
 *  attachments share this entry, so the hold below covers both. `echo` is
 *  false when the message was already echoed at acceptance (held messages). */
function _handOffUserMessage(
  sender: PlainPeerChannel | null,
  msg: ClientUserMessage,
  shouldSteer: boolean,
  echo: boolean,
): void {
  if (msg.images && msg.images.length > 0) {
    void _deliverImageUserMessage(sender, msg, shouldSteer, echo).catch((error) => {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`[remote-pi] failed delivering image message id=${msg.id}: ${detail}`);
    });
    return;
  }
  const previousTurnId = ext.currentTurnId;
  const seededTurnId = !shouldSteer || ext.currentTurnId === null;
  if (seededTurnId) ext.currentTurnId = msg.id;
  // Always include a streaming delivery mode for app-originated messages.
  // The SDK ignores `deliverAs` when idle, but requires it when a turn is
  // already running. This avoids a race where Remote Pi's mirror has not
  // seen turn_start/currentTurnId yet but the SDK is already busy.
  const wake = _wakeAgent(msg.text, `app user_message id=${msg.id}`, "steer");
  if (!wake.ok) {
    if (seededTurnId) ext.currentTurnId = previousTurnId;
    // Review F2 — nothing ran: the id must not swallow a retry.
    ext.handledMessageIds.delete(msg.id);
    const error: ServerMessage = {
      type: "error",
      code: "internal_error",
      in_reply_to: msg.id,
      message: `Agent rejected incoming message: ${wake.detail}`,
    };
    if (sender) sender.send(error);
    else _broadcastToActive(error);
    return;
  }
  if (shouldSteer) _trackPendingSteer(msg.id, msg.text);
  if (echo) _echoUserMessage(msg, shouldSteer);
}

// ── Plan/189 — the SDK's prompt gate ─────────────────────────────────────────
//
// `pi.sendUserMessage()` returns void. When the SDK cannot take the prompt it
// rejects asynchronously and reports that only to its HOST (the TUI or RPC
// client shows "send_user_message: …"), never to the extension that called
// it. Two such moments exist (agent-session.js, 1.11.0):
//
//  - a manual compaction (`/compact`, RPC, `ctx.compact()`): `prompt()` throws
//    "Cannot submit a prompt while compaction is in progress" (L1791) until
//    the compaction is over;
//  - the `session_compact` handler itself: the SDK emits it BEFORE it clears
//    the compaction state (L2495 vs L2511), so a handoff from there is dropped
//    the same way.
//
// A message handed over in that window was echoed to the phone as accepted
// and then vanished. The TUI never hands over there: it keeps what the user
// submitted in `compactionQueuedMessages` and sends it once compaction ended.
// This is the same shape for messages the app already submitted.

/** Whether the SDK takes a prompt right now. `ctx.isIdle()` and `ctx.signal`
 *  are live: a run that streams has a signal, so prompts are queued into it;
 *  busy without a signal is a compaction, which refuses them. No probe (unit
 *  doubles, a ctx gone stale after a session switch, an older SDK) means
 *  unknown, and the handoff goes through exactly as before. */
function _sdkAcceptsPrompts(): boolean {
  const ctx = (ext.lastEventCtx ?? ext.lastCtx) as {
    isIdle?: () => boolean;
    signal?: AbortSignal | undefined;
  } | null;
  if (!ctx || typeof ctx.isIdle !== "function") return true;
  try {
    if (ctx.isIdle()) return true;
    return ctx.signal !== undefined && ctx.signal !== null;
  } catch {
    return true;
  }
}

/** Poll budget for one wait: ten minutes at the default cadence. Past it the
 *  messages stay held and the next lifecycle event retries them. */
const _HELD_FLUSH_MAX_POLLS = 2400;

function _armHeldFlush(): void {
  if (ext.heldFlushTimer !== null) return;
  if (ext.heldFlushAttempts >= _HELD_FLUSH_MAX_POLLS) return;
  ext.heldFlushAttempts += 1;
  ext.heldFlushTimer = setTimeout(() => {
    ext.heldFlushTimer = null;
    _retryRefusedHandOffs();
  }, ext.heldFlushPollMs);
  // Never keep a daemon alive for a retry.
  ext.heldFlushTimer.unref?.();
}

/** Plan/189 — accept a message now and keep it for the SDK. `echo` is false
 *  for a message that was echoed already (a hand-over that found the SDK busy
 *  again). A one-shot model override rides along until the message is sent. */
function _holdUserMessage(
  msg: ClientUserMessage,
  shouldSteer: boolean,
  echo: boolean,
  followUp = false,
): void {
  ext.heldUserMessages.push({
    id: msg.id,
    text: msg.text,
    ...(msg.images && msg.images.length > 0 ? { images: msg.images } : {}),
    ...(msg.model && !shouldSteer ? { model: msg.model } : {}),
    shouldSteer,
    ...(followUp ? { followUp: true } : {}),
  });
  if (echo) _echoUserMessage(msg, shouldSteer);
  _armHeldFlush();
}

/** Review F2 — messages the phone was told are accepted will not run after
 *  all: the relay stopped, another session started, or the handoff was
 *  refused. Forget their ids. The next send under such an id must run, not
 *  be confirmed as delivered. Ids of messages that did run stay. */
function _forgetHandledMessages(items: readonly { id: string }[]): void {
  for (const item of items) ext.handledMessageIds.delete(item.id);
}

/** Tell the sender, or every owner when the message was held (no channel). */
function _replyError(sender: PlainPeerChannel | null, error: ServerMessage): void {
  if (sender) sender.send(error);
  else _broadcastToActive(error);
}

/** Plan/189 — messages the phone was told are accepted (they were echoed) but
 *  that have not reached the SDK: queued follow-ups and messages held for a
 *  compaction. Taken out of the queues as one unit, so a Stop can return them
 *  instead of letting them start a turn behind the user's back. */
type EchoedUnstarted = { followUps: PendingFollowUp[]; held: HeldUserMessage[] };

function _takeEchoedUnstarted(): EchoedUnstarted {
  const taken = { followUps: ext.pendingFollowUps, held: ext.heldUserMessages };
  ext.pendingFollowUps = [];
  _forgetHeldUserMessages();
  return taken;
}

/** The abort did not happen: nothing was stopped, so nothing is returned. */
function _restoreEchoedUnstarted(taken: EchoedUnstarted): void {
  ext.pendingFollowUps = [...taken.followUps, ...ext.pendingFollowUps];
  ext.heldUserMessages = [...taken.held, ...ext.heldUserMessages];
  if (ext.heldUserMessages.length > 0) _armHeldFlush();
}

/** Tell every owner which echoed messages did not run, with their content:
 *  the app takes the bubble out of the transcript and puts an attachment back
 *  in the composer. Older apps ignore the unknown frame type. */
function _announceReturnedMessages(taken: EchoedUnstarted): void {
  const items = [...taken.followUps, ...taken.held].map((item) => ({
    id: item.id,
    text: item.text,
    ...(item.images && item.images.length > 0 ? { images: item.images } : {}),
  }));
  if (items.length === 0) return;
  // Plan/189 (M6) — none of these ran, and the app gives them back to the
  // user, who may send one again under its own id. That is a new send.
  _forgetHandledMessages(items);
  _broadcastToActive({ type: "queued_returned", reason: "stopped", items });
}

function _forgetHeldUserMessages(): void {
  if (ext.heldFlushTimer !== null) clearTimeout(ext.heldFlushTimer);
  ext.heldFlushTimer = null;
  ext.heldFlushAttempts = 0;
  ext.heldUserMessages = [];
}

/** Plan/189 (M4) — true while held messages are handed over one after
 *  another. The loop takes what arrives meanwhile, so a second trigger in
 *  that time has nothing to do. */
let _heldFlushRunning = false;

/** Hand the SDK everything it refused earlier, then run the queue drains.
 *  Runs on the retry poll and at every lifecycle point where the SDK may have
 *  become ready again (turn_end, agent_end, session_compact and its failure).
 *  Held messages leave one after another, in their order (see
 *  [_flushHeldUserMessages]). */
function _retryRefusedHandOffs(): void {
  if (_heldFlushRunning) return;
  if (!_sdkAcceptsPrompts()) {
    _armHeldFlush();
    return;
  }
  ext.heldFlushAttempts = 0;
  // Nothing held: the queue drains run now, as they always did.
  if (ext.heldUserMessages.length === 0) {
    _maybeDrainQueuedItem();
    _maybeDrainFollowUp();
    return;
  }
  _heldFlushRunning = true;
  void _flushHeldUserMessages()
    .catch((error) => {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`[remote-pi] handing over held messages failed: ${detail}`);
    })
    .finally(() => {
      _heldFlushRunning = false;
      // What could not leave yet, because the SDK refuses again, waits for
      // the poll.
      if (ext.heldUserMessages.length > 0) _armHeldFlush();
    });
}

/** Plan/189 (M4) — hand the held messages to the SDK in their order, one at
 *  a time, then run the queue drains.
 *
 *  Review F3 — a message stays in the hold until its wake takes it, in one
 *  step. Inside an await before that (an attachment's preview, a model
 *  switch) a Stop returns it with the others, and it does not wake the agent
 *  after the abort. */
async function _flushHeldUserMessages(): Promise<void> {
  while (ext.heldUserMessages.length > 0) {
    if (!_sdkAcceptsPrompts()) return;
    const item = ext.heldUserMessages[0];
    if (!item) return;
    const images = item.images && item.images.length > 0 ? { images: item.images } : {};
    const msg: ClientUserMessage = {
      type: "user_message",
      id: item.id,
      text: item.text,
      ...images,
      ...(item.model ? { model: item.model } : {}),
    };
    // `take` hands the message over (once); `take.peek` only asks whether a
    // Stop took it in the meantime.
    let taken = false;
    const take = Object.assign(
      (): boolean => {
        if (taken) return true;
        if (ext.heldUserMessages[0] !== item) return false;
        ext.heldUserMessages.shift();
        taken = true;
        return true;
      },
      { peek: (): boolean => taken || ext.heldUserMessages[0] === item },
    );
    // Plan/189 (M4a) — decided now, not when the message was held: a turn
    // may have started meanwhile. That turn keeps its id. The message is
    // steered into it, or queued behind it when the phone asked for a
    // follow-up.
    const busy = _isBusyForQueueDrain();
    if (item.followUp && busy) {
      if (take()) ext.pendingFollowUps.push({ id: item.id, text: item.text, ...images });
      continue;
    }
    const shouldSteer = item.shouldSteer || busy;
    if (item.model && !shouldSteer) {
      // A one-shot model switch is async and starts a turn of its own, so
      // the rest waits until it has handed its message over. It is skipped
      // in a running turn, where the model is ignored for any message.
      await _sendWithModelOverride(null, msg, false, take);
      // The SDK refused again and the message was held once more, without
      // its model: that copy sits at the end. Back to the head, where it was.
      const again = ext.heldUserMessages.findIndex((held) => held.id === item.id);
      if (again > 0) {
        const [reheld] = ext.heldUserMessages.splice(again, 1);
        if (reheld) ext.heldUserMessages.unshift(reheld);
      }
      continue;
    }
    if (msg.images && msg.images.length > 0) {
      try {
        await _deliverImageUserMessage(null, msg, shouldSteer, false, take);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.error(`[remote-pi] failed delivering image message id=${msg.id}: ${detail}`);
      }
      continue;
    }
    if (take()) _handOffUserMessage(null, msg, shouldSteer, false);
  }
  _maybeDrainQueuedItem();
  _maybeDrainFollowUp();
}

// ── Cross-PC mesh wiring (plan/25 Wave B/C) ───────────────────────────────────

/**
 * Hand the live relay to MeshNode so it can bring up the cross-PC bridge
 * (BrokerRemote + sibling discovery) — but only when this Pi is the leader
 * (broker host). MeshNode is idempotent + re-attaches across UDS failovers,
 * so this is safe to call from `_cmdStart`, relay reconnect, or SelfRevoke.
 * No-op until the relay WS + cached identity are both present.
 */
function _attachBridgeIfReady(): void {
  if (!ext.meshNode || !ext.relay || !ext.relayUrl || !ext.cachedEd25519) return;
  // A newly-created SelfRevoke producer must publish its own initial verified
  // or fallback snapshot before any retained topology is allowed to attach.
  if (ext.selfRevoke !== null) {
    if (
      ext.selfRevokeTopologyReadyEpoch !== ext.selfRevokeEpoch ||
      ext.selfRevokeTopology === null
    ) {
      return;
    }
    if (!ext.meshNode.hasTopology()) ext.meshNode.setTopology(ext.selfRevokeTopology);
  }
  void ext.meshNode
    .attachBridge({ relay: ext.relay, relayUrl: ext.relayUrl, keypair: ext.cachedEd25519 })
    .catch((error: unknown) => {
      // UDS still works, but make the cross-PC outage visible. MeshNode's
      // bounded retry handles transient leader/broker/attach failures (#189).
      console.warn(`[remote-pi] event=mesh_bridge_attach_failed reason=${String(error)}`);
    });
}

/**
 * Prefer an explicit ctx, then the always-fresh session_start ctx, then the
 * last command ctx. Relay/async paths must not rely on `ext.lastCtx` alone —
 * the SDK marks captured command ctxs stale after session replacement.
 * @see https://github.com/jacobaraujo7/remote_pi/issues/55
 */
function _liveCtx(
  preferred?: { ui?: unknown } | null,
): { ui?: unknown } | null {
  return preferred ?? ext.lastEventCtx ?? ext.lastCtx ?? null;
}

/**
 * Read `ctx.ui` without letting a stale-ctx getter become an uncaughtException.
 * Optional chaining does NOT protect against a throwing getter.
 */
function _ctxUi(preferred?: { ui?: unknown } | null): {
  setStatus?: (k: string, v: string | undefined) => void;
  setTitle?: (t: string) => void;
  notify?: (message: string, level?: string) => void;
  theme?: FooterTheme;
} | null {
  const target = _liveCtx(preferred);
  if (!target) return null;
  try {
    return (target.ui as {
      setStatus?: (k: string, v: string | undefined) => void;
      setTitle?: (t: string) => void;
      notify?: (message: string, level?: string) => void;
      theme?: FooterTheme;
    } | null | undefined) ?? null;
  } catch {
    // Stale after newSession/fork/switchSession/reload — caller no-ops.
    return null;
  }
}

/** Best-effort TUI notify; never throws (relay reconnect must not crash pi). */
function _safeNotify(message: string, level: "info" | "warning" | "error" = "info"): void {
  try {
    const ui = _ctxUi();
    if (ui && typeof ui.notify === "function") ui.notify(message, level);
  } catch {
    /* never let notify take down the process */
  }
}

/** Refreshes the Pi TUI footer slots from current module state. Safe no-op when ctx lacks ui. */
function _refreshFooter(ctx?: { ui?: { setStatus?: unknown; setTitle?: unknown } } | null): void {
  // Prefer live session_start ctx over capturable-stale command ctx (issue #55).
  let ui: {
    setStatus?: (k: string, v: string | undefined) => void;
    setTitle?: (t: string) => void;
    theme?: FooterTheme;
  } | null;
  try {
    ui = _ctxUi(ctx);
  } catch {
    return;
  }
  if (!ui || typeof ui.setStatus !== "function" || typeof ui.setTitle !== "function") return;
  try {
    const headlessBadge = formatHeadlessStatus(_buildLiveMeshSnapshot().summary);
    const theme = ui.theme && typeof ui.theme.fg === "function" ? ui.theme : undefined;
    const state: FooterState = {
      session: ext.sessionName ?? undefined,
      peerCount: ext.sessionPeerCount,
      relayOn: ext.state !== "idle",
      // `devicePaired` now reflects "any owner currently attached" — picks one
      // shortid representatively (multi-owner UX detail surfaces in the
      // `/remote-pi status` line, not the footer slot).
      devicePaired: _anyPeerActive() ? ext.peerShort : undefined,
      hasPairings: ext.hasGlobalPairings,
      agentName: ext.meshNode?.name(),
      headlessBadge,
    };
    updateFooter(
      {
        ui: {
          setStatus: ui.setStatus.bind(ui),
          setTitle: ui.setTitle.bind(ui),
          ...(theme ? { theme } : {}),
        },
      },
      state,
    );
  } catch {
    // setStatus/setTitle can also throw if the runner went stale mid-call.
  }
}

// Epoch ms when the state machine entered 'started' (last /remote-pi start).
// Used by session_sync to let the app detect Pi restarts (and force a full
// replay). Cleared on _goIdle.

// Snapshot of agent messages, captured on every agent_end event. Used to
// answer session_sync. Cleared on _goIdle.
function _queuedStateMessage(): ServerMessage {
  const first = ext.queuedItems[0];
  return {
    type: "queued_message_state",
    ...(first ? { id: first.id, text: first.text } : {}),
    items: ext.queuedItems.map((item) => ({ ...item })),
  };
}

function _sendQueuedState(sender: PlainPeerChannel): void {
  sender.send(_queuedStateMessage());
}

function _broadcastQueuedState(): void {
  _broadcastToActive(_queuedStateMessage());
}

function _resetQueuedItems({ broadcast = false }: { broadcast?: boolean } = {}): void {
  ext.queuedItems = [];
  if (broadcast) _broadcastQueuedState();
}

function _upsertQueuedItem(item: AndroidQueuedItem): void {
  const index = ext.queuedItems.findIndex((existing) => existing.id === item.id);
  if (index === -1) {
    ext.queuedItems = [...ext.queuedItems, item];
  } else {
    ext.queuedItems = [
      ...ext.queuedItems.slice(0, index),
      item,
      ...ext.queuedItems.slice(index + 1),
    ];
  }
  _broadcastQueuedState();
}

function _clearQueuedItems(targetId?: string): void {
  ext.queuedItems = targetId
    ? ext.queuedItems.filter((item) => item.id !== targetId)
    : [];
  _broadcastQueuedState();
}

function _isBusyForQueueDrain(): boolean {
  return ext.currentTurnId !== null || ext.myRoomMeta?.working === true;
}

/** Plan/178 — the SDK persisted a user row. When it is one the app sent,
 *  link its timestamp to the app's id, in memory and in the file. Keyed by
 *  the session id: the SDK writes the session file only after this event,
 *  so for the first row of a session there is no file to look up yet. */
function _linkOriginToRow(m: { timestamp?: unknown; content?: unknown }): void {
  const id = takeOrigin(ext.messageOrigins, stringifyContent(m.content));
  if (id === null) return;
  rememberOrigin(ext.messageOrigins, ext.piSessionId, _tsOf(m as BufferMsg), id, piperHomeDir());
}

function _normalizeSteerText(text: string): string {
  return text.trim();
}

function _trackPendingSteer(id: string, text: string, hasImage = false): void {
  const key = _normalizeSteerText(text);
  // Plan/189 — an attachment sent without a caption has no text to match. It
  // is still tracked, flagged so the SDK's row can find it by its image.
  if (!key) {
    if (hasImage) ext.pendingSteers.push({ id, text: "", imageOnly: true });
    return;
  }
  ext.pendingSteers.push({ id, text: key });
}

/** Whether a persisted user row carries an image block. */
function _contentHasImage(content: unknown): boolean {
  return Array.isArray(content)
    && content.some((block) => (block as { type?: unknown } | null)?.type === "image");
}

function _consumePendingSteerForStartedUser(content: unknown): string | null {
  if (ext.pendingSteers.length === 0) return null;
  const text = stringifyContent(content);
  // Plan/189 — a row that is only an image is the oldest captionless steer.
  if (!text && _contentHasImage(content)) {
    const imageIndex = ext.pendingSteers.findIndex((item) => item.imageOnly === true);
    if (imageIndex >= 0) {
      const [item] = ext.pendingSteers.splice(imageIndex, 1);
      return item.id;
    }
  }
  const key = _normalizeSteerText(text);
  const index = key ? ext.pendingSteers.findIndex((item) => item.text === key) : -1;
  const [item] = ext.pendingSteers.splice(index >= 0 ? index : 0, 1);
  return item?.id ?? null;
}

function _broadcastConsumedSteerForUserContent(content: unknown): void {
  const text = stringifyContent(content);
  if (ext.lastConsumedSteerText === text) {
    ext.lastConsumedSteerText = null;
    return;
  }
  const id = _consumePendingSteerForStartedUser(content);
  if (!id) return;
  ext.lastConsumedSteerText = text;
  _broadcastToActive({ type: "steer_consumed", id });
}

function _maybeDrainQueuedItem(): void {
  if (_isBusyForQueueDrain()) return;
  if (ext.queuedItems.length === 0) return;
  // Plan/189 — the SDK refuses prompts while it compacts. The item stays at
  // the head of the queue and the poll drains it when the SDK is ready.
  if (!_sdkAcceptsPrompts()) {
    _armHeldFlush();
    return;
  }
  const item = ext.queuedItems.shift();
  if (!item) return;
  _broadcastQueuedState();

  const previousTurnId = ext.currentTurnId;
  ext.currentTurnId = item.id;
  const msg: ClientUserMessage = { type: "user_message", id: item.id, text: item.text };
  const wake = _wakeAgent(item.text, `queued app user_message id=${item.id}`, "steer");
  if (!wake.ok) {
    ext.currentTurnId = previousTurnId;
    ext.queuedItems = [item, ...ext.queuedItems];
    _broadcastQueuedState();
    _broadcastToActive({
      type: "error",
      code: "internal_error",
      in_reply_to: item.id,
      message: `Agent rejected queued message: ${wake.detail}`,
    });
    return;
  }
  _echoUserMessage(msg, false);
}

/**
 * Plan/127 — drain one pending follow-up when the room is idle. Mirrors
 * `_maybeDrainQueuedItem`: sets `currentTurnId` to the follow-up id BEFORE
 * waking the agent, so the follow-up's turn streams back attributed to that
 * id (the app already rendered the committed follow-up bubble at send time).
 * The follow-up is NOT re-echoed here — it was echoed when the app sent it.
 *
 * Plan/189 — two fixes. The handoff names `followUp`: the drains run from
 * `agent_end` and `turn_end`, where the SDK's run is still active and a plain
 * prompt is rejected ("Agent is already processing") and lost; with the mode
 * the SDK queues it and runs it before the run settles. An image rides along.
 */
function _maybeDrainFollowUp(): void {
  if (_isBusyForQueueDrain()) return;
  if (ext.pendingFollowUps.length === 0) return;
  // Plan/189 — see _maybeDrainQueuedItem: never hand off into a compaction.
  if (!_sdkAcceptsPrompts()) {
    _armHeldFlush();
    return;
  }
  const item = ext.pendingFollowUps.shift();
  if (!item) return;
  const previousTurnId = ext.currentTurnId;
  ext.currentTurnId = item.id;
  const wake = _wakeAgent(
    item.images && item.images.length > 0
      ? contentFromUserMessage({ type: "user_message", id: item.id, text: item.text, images: item.images })
      : item.text,
    `app follow-up user_message id=${item.id}`,
    "followUp",
  );
  if (!wake.ok) {
    ext.currentTurnId = previousTurnId;
    ext.pendingFollowUps = [item, ...ext.pendingFollowUps];
    _broadcastToActive({
      type: "error",
      code: "internal_error",
      in_reply_to: item.id,
      message: `Agent rejected follow-up message: ${wake.detail}`,
    });
  }
}

/** Test-only override of the message buffer. */
/**
 * Test-only: emulate what `/remote-pi` does on the returning-user path
 * (join the local mesh, then start the relay) without touching the FS for
 * a `localConfigExists()` lookup. Lets tests bring the relay up without
 * mocking the wizard or the local config storage.
 *
 * Typed loosely to accept any ctx shape with `ui.notify` + `cwd` — the
 * unit tests use minimal mocks that don't satisfy the full
 * `ExtensionContext` interface.
 */
export async function _connectForTest(ctx: unknown): Promise<void> {
  const real = ctx as Parameters<typeof _cmdJoin>[0];
  await _cmdJoin(real);
  await _cmdStart(real);
}

/** Test-only: tear everything down (mirrors `/remote-pi stop`). */
export async function _stopForTest(ctx: unknown): Promise<void> {
  await _cmdStop(ctx as Parameters<typeof _cmdStop>[0]);
}

/** Test-only: read/reset the `ext.disposed` flag. Production clears it only when
 *  a host reuses this module for a replacement session; tests share one module
 *  across cases, so they also reset it to avoid cross-test pollution. */
export function _getDisposedForTest(): boolean { return ext.disposed; }
export function _setDisposedForTest(v: boolean): void { ext.disposed = v; }

/** Test-only: reset the once-per-session auto-init gate so session_start re-runs it. */
export function _resetAutoInitedForTest(): void { ext.autoInited = false; }

/** Test-only: set the auto-init gate for lifecycle replacement tests. */
export function _setAutoInitedForTest(value: boolean): void { ext.autoInited = value; }

/** Test-only: true when this instance holds a live local-mesh node. */
export function _hasMeshNodeForTest(): boolean { return ext.meshNode !== null; }

/** Test-only: drive the current real SelfRevoke producer through one sweep. */
export async function _checkSelfRevokeForTest(): Promise<void> {
  await ext.selfRevoke?.checkOnce();
}

/** Test-only: the effective (possibly `#N`-suffixed) name the cwd-lock reserved. */
export function _getLockedNameForTest(): string | null { return ext.lockedName; }

/** Test-only: release + clear the cwd lock (the lock normally survives stop). */
export function _resetCwdLockForTest(): void {
  try { ext.cwdLock?.release(); } catch { /* ignored */ }
  ext.cwdLock = null;
  ext.lockedName = null;
}

/**
 * Test-only: relay-only startup, no UDS mesh join. Replaces the old
 * `remote-pi relay start` handler that some tests captured to bring up
 * the relay in isolation (e.g. ping/pong tests that don't care about the
 * agent-network broker).
 */
export async function _startRelayForTest(ctx: unknown): Promise<void> {
  await _cmdStart(ctx as Parameters<typeof _cmdStart>[0]);
}

/** Test-only: public marker for canceled-keypair cache regression checks. */
export function _getCachedPublicKeyForTest(): string | null {
  return ext.cachedEd25519
    ? Buffer.from(ext.cachedEd25519.publicKey).toString("base64")
    : null;
}

export function _setMessageBufferForTest(msgs: unknown[]): void {
  ext.messageBuffer = msgs as BufferMsg[];
}

/** Plan/178 — test-only: a view of the links this process holds. */
export function _messageOriginsForTest(): {
  pending: number;
  byTs: ReadonlyMap<number, string>;
} {
  return { pending: ext.messageOrigins.pending.length, byTs: ext.messageOrigins.byTs };
}

/** Plan/178 — test-only: forget every link between app messages and rows
 *  that this process holds, as a restart would. The durable file is kept. */
export function _forgetOriginsForTest(): void {
  ext.messageOrigins = createOriginState();
}

/** Test-only accessor: returns a defensive copy of the buffer. */
export function _getMessageBufferForTest(): unknown[] {
  return [...ext.messageBuffer];
}

/** Plan/128 — test-only: drop the cached durable-history index (between tests). */
export function _resetHistoryIndexForTest(): void {
  ext.historyIndex = null;
}

/** Plan/145 — test-only: ledger introspection. */
export function _getRoomSeqForTest(): number {
  return ext.roomSeq;
}

/** Plan/145 — test-only: the journaled seqs, oldest first. */
export function _getJournalSeqsForTest(): number[] {
  return ext.roomJournal.map((f) => f.seq);
}

/** Plan/145 — test-only: drive the session_new reset path directly. */
export function _resetSessionForNewForTest(inReplyTo: string): void {
  _resetSessionForNew(inReplyTo);
}

/** Test-only override of session started timestamp. */
export function _setSessionStartedAtForTest(ts: number | null): void {
  ext.sessionStartedAt = ts;
}

/** Test-only: reset the cached model name (between tests). */
export function _setCurrentModelForTest(name: string | undefined): void {
  ext.currentModel = name;
}

/** Test-only: read the active turn id used for plain `cancel` routing. */
export function _getCurrentTurnIdForTest(): string | null {
  return ext.currentTurnId;
}

/** Test-only: seeds ext.currentTurnId (normally set by the user_message
 *  routing path) so cleanup-on-last-owner-offline can be asserted directly. */
export function _setCurrentTurnIdForTest(v: string | null): void {
  ext.currentTurnId = v;
}

export function _getPendingSteerIdsForTest(text: string): string[] {
  const key = _normalizeSteerText(text);
  return ext.pendingSteers.filter((item) => item.text === key).map((item) => item.id);
}

/** Test-only: override the bound AgentSession so a spy can capture the
 *  content handed to `sendUserMessage` (plan/30 multimodal ingest). */
export function _setPiForTest(pi: unknown): void {
  ext.pi = pi as typeof ext.pi;
}

/** Plan/170 — pin `ext.myRoomId` for ask_notice handler tests (device-room
 *  guard). Null restores "not joined". */
export function _setRoomIdForTest(roomId: string | null): void {
  ext.myRoomId = roomId;
}

/**
 * Persist a model change to the PROJECT settings (`<cwd>/.pi/settings.json`) so
 * a model picked from the app survives a Pi/daemon restart. `pi.setModel` only
 * sets the LIVE model — on the next restart a fresh session reads the saved
 * default and reverts (the reported bug). We write the PROJECT scope, NOT
 * global, deliberately: the SDK merges global←project with PROJECT winning
 * (`SettingsManager`), so a folder that already has a project default (every
 * created daemon does) would shadow a global write like the TUI's. Project
 * scope is also correct for a fleet — each daemon keeps its own model rather
 * than leaking one default globally.
 *
 * Read-merge-write + best-effort: preserves other keys and never throws (a
 * settings write must not fail the live model change, which already applied).
 */
function _persistModelDefault(provider: string, modelId: string): void {
  try {
    const path = join(process.cwd(), ".pi", "settings.json");
    let obj: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
      if (parsed && typeof parsed === "object") obj = parsed as Record<string, unknown>;
    } catch { /* no existing/parseable file → start fresh */ }
    obj["defaultProvider"] = provider;
    obj["defaultModel"] = modelId;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(obj, null, 2));
  } catch { /* best-effort — model change already applied live */ }
}

type ClientUserMessage = Extract<ClientMessage, { type: "user_message" }>;

// Per-turn messaging state

// Module-level pi reference

// Plan/100 — Bridge to pi-ask's clarification-flow events. null until the
// extension factory wires it (and null if the SDK exposes no events bus).


// Cached keypair (loaded once, reused across start/pair cycles)

// Mesh-membership poller (plan/24 Wave 3). Lives across the relay
// connection lifecycle: started in _cmdStart after the WS is up, stopped
// in _goIdle when the relay is torn down.

// Per-cwd lock acquired by the first `/remote-pi` invocation in this
// process. Holds the UDS socket open until the process exits (OS auto-
// releases on crash too). Stays held across `/remote-pi stop` cycles —
// only released when the Node process itself dies.
// Effective mesh name this instance locked. Equals the configured/derived name,
// OR a `#N`-suffixed variant when another agent already holds that (cwd, name)
// in this folder (same-name agents coexist instead of being refused). `_cmdJoin`
// registers under this name; the broker confirms it (and may bump it again under
// a live race). Null until the lock is acquired.

// ── Session sync limit (plan/128 payload guard) ─────────────────────────────────────
//
// Configurable via REMOTE_PI_SYNC_LIMIT (positive int, default 2000). Read on
// every session_sync. This is a wire payload GUARD, not the old mirror-cache
// 30-event window: the client's `limit` is honored up to this max, and when the
// client omits `limit` the whole page (up to this default) is served — a few
// thousand events so a typical session loads in one initial sync.
const SYNC_LIMIT_DEFAULT = 2000;
function _getSyncLimit(): number {
  const raw = process.env["REMOTE_PI_SYNC_LIMIT"];
  const parsed = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : SYNC_LIMIT_DEFAULT;
}

// ── Relay reconnect state ─────────────────────────────────────────────────────
// Backoffs in ms: 1s, 2s, 5s, 10s, 30s, then stays at 30s.
const RECONNECT_BACKOFFS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

// Every initial connect/reconnect candidate captures this generation. Stop,
// relay-off, and an unexpected close invalidate older async continuations.
// Root startup has pre-candidate awaits (cwd lock, wizard) that relay/mesh
// generations cannot safely represent: child startup intentionally advances
// those generations. Stop/off/session replacement advance this separate epoch
// so a queued root can never regain authority by creating a newer child.
// Coalesces concurrent `/remote-pi` startup paths inside ONE extension instance.
// Separate Pi processes still keep the existing #N behavior via the cwd lock.

type RootRestartAuthority = Readonly<{
  rootLifecycleGeneration: number;
}>;

function _isCurrentRootLifecycle(generation: number): boolean {
  return !ext.disposed && generation === ext.rootLifecycleGeneration;
}

/** Test-only: exposes pending reconnect timer state. */
export function _hasPendingReconnect(): boolean {
  return ext.reconnectTimer !== null;
}

/**
 * Public state-snapshot helper. Returns the derived UX state, not the raw
 * `ext.state` enum: the W2D refactor collapsed the internal machine to
 * `idle | started` and made `paired` a derived metric
 * (`ext.activePeers.size > 0`). Tests and the footer keep the three-state
 * mental model via this getter.
 */
export function _getState(): "idle" | "started" | "paired" {
  if (ext.state === "idle") return "idle";
  return ext.activePeers.size > 0 ? "paired" : "started";
}

/** Test-only: number of owners currently attached via PlainPeerChannel. */
export function _getActivePeerCountForTest(): number {
  return ext.activePeers.size;
}

/**
 * Test-only (plan/134): the live room-meta mirror — lets tests assert that
 * teardown paths (`_goIdle`, session rebind) cleared a stale
 * `waiting_for_input` without needing a relay round-trip. Indexed access
 * type keeps this in lockstep with `ExtensionState.myRoomMeta`.
 */
export function _getRoomMetaForTest(): ExtensionState["myRoomMeta"] {
  return ext.myRoomMeta;
}

/** Test-only: true if a specific peer (base64 std) has an attached channel. */
export function _hasActivePeerForTest(appPeerIdStd: string): boolean {
  return ext.activePeers.has(appPeerIdStd);
}

/**
 * Test-only (plan/137, PR #59 review #2): the bridge-flow half of the merged
 * `waiting_for_input` flag. Lets tests prove the `session_start` rebind kept
 * the `onActiveFlowsChanged` hook wired — the flag flipping on a `started`
 * event is the observable of that wiring, no relay needed.
 */
export function _getWaitingBridgeFlowForTest(): boolean {
  return ext.waitingBridgeFlow;
}

/** Test-only (plan/190): shrink the auto-cancel grace period. */
export function _setUiMirrorUnattendedMsForTest(ms: number): void { ext.uiMirrorUnattendedMs = ms; }

/** Test-only (plan/190): titles of the dialogs the mirror has open, oldest first. */
export function _uiMirrorPendingForTest(): string[] {
  return (ext.uiMirror?.pendingRequests() ?? []).map(
    (m) => "title" in m ? String(m.title) : "",
  );
}

// ── Multi-channel helpers ─────────────────────────────────────────────────────

/**
 * Sends `msg` to every currently-attached owner channel. The default
 * dispatch for application-level events that are part of "the agent
 * session is doing X" (agent_chunk, tool_request, tool_result, agent_done,
 * user_input mirror, room_meta_update, etc.) — all paired devices see the
 * same stream.
 *
 * Per-request responses (e.g. `session_history` answering a specific
 * `session_sync` query, or `pair_ok` answering `pair_request`) must NOT
 * use this — they go to the sender channel directly.
 */
export function _broadcastToActive(msg: ServerMessage): void {
  _broadcastReporting(msg);
}

/**
 * Plan/171 — `_broadcastToActive` with a receipt. Same single choke point for
 * probe + ledger stamp + journal + fan-out (nothing else may stamp); callers
 * that owe the sender an audit trail (`ask_notice`) read the stamped frame's
 * `seq`/`epoch` (null when no session has started → unstamped) and the number
 * of owner channels that actually took the frame.
 */
export function _broadcastReporting(msg: ServerMessage): {
  seq: number | null;
  epoch: number | null;
  recipients: number;
} {
  _probeBroadcast(msg);
  const frame = _stampBroadcast(msg);
  let recipients = 0;
  for (const ch of ext.activePeers.values()) {
    try {
      ch.send(frame);
      recipients++;
    } catch { /* best-effort per channel */ }
  }
  const stamped = frame as { seq?: number; epoch?: number };
  return { seq: stamped.seq ?? null, epoch: stamped.epoch ?? null, recipients };
}

// ── Plan/145 — delivery ledger ──────────────────────────────────────────────
//
// Every owner-bound broadcast frame carries `(epoch, seq)` so the app can
// DETECT a loss instead of guessing it from turn-boundary heuristics (the
// pre-145 failure class: a lost frame mid-turn — e.g. the ask_user sheet —
// blocks the turn, so `run_done` never fires and no healer ever engages).
//
//   - `seq`   per-room monotone int, stamped HERE at the single choke point.
//   - `epoch` == ext.sessionStartedAt (already the app's restart detector).
//   - Journal: bounded in-memory ring of the stamped frames. A client that
//     reports itself behind (`report_seq`) gets the missing range replayed
//     unicast; a gap the ring no longer covers (or an epoch mismatch) gets a
//     `sync_needed` nudge — the full session_sync merge stays the backstop.
//   - Per-sender query answers (session_history, pendingRequests replays,
//     pair_ok, …) are NEVER stamped and never journaled: they are not stream
//     members, so a stamp would look like a gap to the receiver.
//
// Frames broadcast while NO owner is attached are still stamped + journaled:
// a phone that attaches mid-turn and reports its seq can then be caught up
// from the journal without waiting for the next turn boundary.

const JOURNAL_MAX_DEFAULT = 2048;

/** Bounded ring size for `ext.roomJournal`. Env-overridable for tests. */
function _getJournalMax(): number {
  const raw = process.env["REMOTE_PI_JOURNAL_MAX"];
  const parsed = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : JOURNAL_MAX_DEFAULT;
}

/**
 * Stamp `msg` with the next ledger seq + current epoch and append it to the
 * journal. Returns the frame to send (the ORIGINAL when no session has
 * started — pre-start frames are control replies, never stream members).
 * Never mutates `msg`: the stamped copy is what travels and what is journaled.
 */
function _stampBroadcast(msg: ServerMessage): ServerMessage {
  if (ext.sessionStartedAt === null) return msg;
  const frame = { ...msg, seq: ++ext.roomSeq, epoch: ext.sessionStartedAt } as JournaledFrame;
  ext.roomJournal.push(frame);
  const max = _getJournalMax();
  if (ext.roomJournal.length > max) {
    ext.roomJournal.splice(0, ext.roomJournal.length - max);
  }
  return frame;
}

/** Min spacing between replay bursts towards ONE channel (storm guard). */
const REPLAY_MIN_SPACING_MS = 2_000;

// ── Plan/158 — chunked agent_file fetch ───────────────────────────────────

/** One in-flight fetch per channel (plan/158 decision #3, window = 1). */
const _agentFileFetchInFlight = new WeakSet<PlainPeerChannel>();

/**
 * Serve ONE raw chunk of a registry-registered file to ONE requesting owner.
 *
 * Validation discipline (plan/158 decisions #4/#5):
 * - `fileId` is opaque; `absPath` stays on the PC.
 * - Re-stat before AND after reading the slice: a file replaced mid-read
 *   must never yield mixed bytes (`changed` wins over a partial answer).
 * - `mtimeMs` + `bytes` mismatch vs the push-time registry record →
 *   `changed`; missing/unreadable → `gone`; unknown fileId → `not_found`;
 *   concurrent fetch on the same channel → `busy`.
 *
 * Per plan/145's rule, this reply is NEVER stamped/journaled: it is a
 * per-sender query answer, not a stream member. The app retries at the
 * same offset on transport loss — no ledger involvement.
 */
async function _handleAgentFileFetch(
  sender: PlainPeerChannel,
  msg: Extract<ClientMessage, { type: "agent_file_fetch" }>,
): Promise<void> {
  const fail = (code: "not_found" | "gone" | "changed" | "busy") => {
    try {
      sender.send({ type: "agent_file_error", in_reply_to: msg.id, file_id: msg.file_id, code });
    } catch { /* best-effort — channel may be closing */ }
  };

  if (_agentFileFetchInFlight.has(sender)) {
    fail("busy");
    return;
  }
  _agentFileFetchInFlight.add(sender);
  try {
    const entry: AgentFileRegistryEntry | undefined = loadRegistryEntries(
      registryTargetForCwd(process.cwd()),
    ).find((e) => e.fileId === msg.file_id);
    if (!entry) {
      fail("not_found");
      return;
    }

    let st: Stats;
    try {
      st = statSync(entry.absPath);
    } catch {
      fail("gone");
      return;
    }
    if (!st.isFile()) {
      fail("gone");
      return;
    }
    if (st.mtimeMs !== entry.mtimeMs || st.size !== entry.bytes) {
      fail("changed");
      return;
    }
    const offset = Math.floor(msg.offset);
    if (!Number.isFinite(offset) || offset < 0 || offset >= st.size) {
      // A cursor past EOF can only mean the file moved under a mid-download
      // app (or a buggy client) — surface `changed` so it restarts cleanly.
      fail("changed");
      return;
    }

    const len = Math.min(AGENT_FILE_CHUNK_RAW_BYTES, st.size - offset);
    const fh = await open(entry.absPath, "r");
    try {
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, offset);
      // Post-read re-stat (decision #5): the file changed while we read.
      let st2: Stats;
      try {
        st2 = statSync(entry.absPath);
      } catch {
        fail("gone");
        return;
      }
      if (st2.mtimeMs !== entry.mtimeMs || st2.size !== entry.bytes) {
        fail("changed");
        return;
      }
      sender.send({
        type: "agent_file_payload",
        in_reply_to: msg.id,
        file_id: msg.file_id,
        offset,
        total: st.size,
        data: buf.toString("base64"),
        more: offset + len < st.size,
      });
    } finally {
      await fh.close();
    }
  } finally {
    _agentFileFetchInFlight.delete(sender);
  }
}

type ReplayBookkeeping = {
  lastAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  pendingSeq: number | null;
  pendingEpoch: number | null;
};

// WeakMap: the bookkeeping dies with the channel — detach needs no cleanup.
const _replayBookkeeping = new WeakMap<PlainPeerChannel, ReplayBookkeeping>();

/**
 * Handle a client's `report_seq`: replay the journal range it is missing.
 * Rate-limited per channel: reports arriving inside a burst window collapse
 * to the LATEST one, replayed when the window opens. A flapping client
 * re-reporting a gap must not amplify into a replay storm.
 */
function _handleReportSeq(
  sender: PlainPeerChannel,
  msg: { seq: number; epoch: number },
): void {
  if (ext.sessionStartedAt === null) return;
  const now = Date.now();
  const bk = _replayBookkeeping.get(sender) ??
    { lastAt: 0, timer: null, pendingSeq: null, pendingEpoch: null };
  _replayBookkeeping.set(sender, bk);
  const waitMs = bk.lastAt + REPLAY_MIN_SPACING_MS - now;
  if (waitMs <= 0 && bk.timer === null) {
    bk.lastAt = now;
    _replayFromJournal(sender, msg.seq, msg.epoch);
    return;
  }
  bk.pendingSeq = msg.seq;
  bk.pendingEpoch = msg.epoch;
  if (bk.timer === null) {
    const timer = setTimeout(() => {
      bk.timer = null;
      const seq = bk.pendingSeq;
      const epoch = bk.pendingEpoch;
      bk.pendingSeq = null;
      bk.pendingEpoch = null;
      if (seq === null || epoch === null) return;
      bk.lastAt = Date.now();
      _replayFromJournal(sender, seq, epoch);
    }, waitMs);
    // Never let a pending replay keep a daemon process alive.
    (timer as unknown as { unref?: () => void }).unref?.();
    bk.timer = timer;
  }
}

/**
 * Replay every journaled frame with `seq > reportedSeq` to `sender`, in
 * order, keeping the ORIGINAL stamps (replays, not new stream members).
 * Falls back to `sync_needed` when the epoch moved on or the gap underflows
 * the ring. No-op when the client is already current.
 */
function _replayFromJournal(
  sender: PlainPeerChannel,
  reportedSeq: number,
  reportedEpoch: number,
): void {
  if (ext.sessionStartedAt === null) return;
  if (reportedEpoch !== ext.sessionStartedAt) {
    _relayLog(ext.myRoomId, "ledger", `sync_needed epoch app=${reportedEpoch}`);
    try { sender.send({ type: "sync_needed", reason: "epoch" }); } catch { /* best-effort */ }
    return;
  }
  if (reportedSeq >= ext.roomSeq) return; // already current
  const journal = ext.roomJournal;
  const journalStart = journal.length > 0 ? journal[0]!.seq : ext.roomSeq + 1;
  if (reportedSeq + 1 < journalStart) {
    _relayLog(ext.myRoomId, "ledger", `sync_needed overflow app=${reportedSeq} oldest=${journalStart}`);
    try { sender.send({ type: "sync_needed", reason: "overflow" }); } catch { /* best-effort */ }
    return;
  }
  let first = -1;
  let last = -1;
  let n = 0;
  for (const frame of journal) {
    if (frame.seq <= reportedSeq) continue;
    try { sender.send(frame); } catch { /* best-effort per channel */ }
    if (first < 0) first = frame.seq;
    last = frame.seq;
    n++;
  }
  if (n > 0) _relayLog(ext.myRoomId, "ledger", `replay ${first}..${last} n=${n}`);
}

// [probe 2026-08-21] send-side span per turn — pairs with the app's
// StreamProbe SUMMARY to attribute arrival lag upstream (relay/network)
// vs on-device (verify chain / UI). stdout → supervisord.log.
let _probeSendFirst = 0;
let _probeSendCount = 0;
let _probeSendChars = 0;
let _probeSendLast = 0;
/** Plan/140 — record this (cwd → room) mapping for the supervisor's keeper
 *  (durable-history presence for dark rooms). Best-effort by design: an
 *  unwritable home must never break the relay connect path. */
function _registerRoomForKeeper(cwd: string, roomId: string): void {
  try {
    upsertRoom({
      cwd,
      roomId,
      lastSeenAt: Date.now(),
      // Plan/152 — exact resume identity. Undefined on older/minimal ctxs
      // preserves any previously recorded ID in upsertRoom.
      ...(ext.piSessionId ? { sessionId: ext.piSessionId } : {}),
      // Plan/149 / PR #71 review — carry the slot fields the hello just
      // announced (or the reconnect replays): pre-connect turns exist only
      // in memory until the next agent_end; without this, stopping the
      // process right after connect loses them from the registry (keeper
      // announcements + the next `pi --continue` would show stale totals).
      ...(ext.myRoomMeta?.gh_ref !== undefined ? { ghRef: ext.myRoomMeta.gh_ref } : {}),
      ...(ext.myRoomMeta?.stats !== undefined ? { stats: ext.myRoomMeta.stats } : {}),
    });
  } catch { /* best-effort */ }
}

/** Plan/140 — best-effort ask the supervisor's room-keeper to yield `roomId`.
 *  True only when a keeper held it and released; false for any failure
 *  (supervisor offline, pre-plan/140 build, or a REAL session holding the
 *  room — the claim never evicts a live peer). */
async function _claimRoomFromKeeper(roomId: string): Promise<boolean> {
  // Tests (fake timers) skip the real UDS round-trip — the pipe I/O makes
  // the await chain stall under a faked clock.
  if (process.env["REMOTE_PI_SKIP_CLAIM"] === "1") return false;
  try {
    const reply = await callSupervisor({ op: "claim_room", room_id: roomId });
    return reply.dropped === true;
  } catch {
    return false;
  }
}

/** Plan/140 D — per-room relay lifecycle log (`~/.pi/piper/ext-<room>.log`),
 *  one line per event, best-effort. The 2026-09-05/08 incidents were only
 *  explainable from the RELAY side; this makes the daemon side equally
 *  diagnosable (connect attempts, rejects, reclaims, closes, reconnects). */
function _relayLog(roomId: string | null | undefined, event: string, detail = ""): void {
  try {
    const dir = piperHomeDir();
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      join(dir, `ext-${roomId ?? "default"}.log`),
      `${new Date().toISOString()} ${event}${detail ? " " + detail : ""}\n`,
    );
  } catch {
    // Observability only — never break the relay path on an unwritable home.
  }
}

/**
 * Issue #142 — the local roster for "Start session": every Pi live on this
 * host with its folder and assigned name. Cross-PC peers and MCP bridges are
 * left out. Returns `null` when the local mesh is not joined (`!ext.meshNode`)
 * so the caller treats the roster as unknown instead of pruning `rooms.json`.
 */
async function _liveLocalPeers(): Promise<LivePeer[] | null> {
  if (!ext.meshNode) return null;
  const infos = await ext.meshNode.listPeerInfos();
  return filterLocalPiPeers(infos);
}

/**
 * Issue #144 — one line per client frame in this room's ext log, next to
 * the relay lifecycle lines. The 2026-11-28 dark daemon left nothing of the
 * kind: the supervisor's keeper logged the requests it saw, the daemon that
 * had to answer them logged nothing, so "arrived? dropped? answered?" could
 * not be told apart afterwards. Event names and line format:
 * [formatFrameEvent]. Routing facts only — never message content.
 */
function _frameTrace(peerShort: string): FrameTrace {
  return (e) => {
    const line = formatFrameEvent(e, peerShort);
    _relayLog(ext.myRoomId, line.event, line.detail);
  };
}

function _probeBroadcast(msg: ServerMessage): void {
  if (msg.type === "agent_chunk") {
    const t = Date.now();
    if (_probeSendCount === 0) _probeSendFirst = t;
    _probeSendCount++;
    _probeSendChars += msg.delta?.length ?? 0;
    _probeSendLast = t;
  } else if (msg.type === "agent_done") {
    if (_probeSendCount > 0) {
      console.log(
        `[probe] daemon turn: chunks=${_probeSendCount} chars=${_probeSendChars} ` +
        `sendSpan=${_probeSendLast - _probeSendFirst}ms doneAt=${_probeSendLast}`,
      );
      _probeSendCount = 0;
      _probeSendChars = 0;
      _probeSendFirst = 0;
    }
  }
}

/** Returns true when at least one owner is attached. Derived `paired` UX. */
function _anyPeerActive(): boolean {
  return ext.activePeers.size > 0;
}

// ── Owner presence tracking (perf 2026-08-21) ──────────────────────────────────
// The relay pushes `peer_online`/`peer_offline` to subscribers (plano 12). The
// APP already uses this for its Home list; the daemon never subscribed — so a
// channel attached to a phone whose socket died stayed in `ext.activePeers`
// forever, and every broadcast kept dual-signing (v1+v2) and unicasting frames
// to a dead dest. The relay dropped each one as "dest not found" (INFO-spam in
// relay.log) after we burned the CPU signing it. Fix: subscribe to presence
// for every known owner; on `peer_offline` detach the channel (sends stop at
// the source); on `peer_online` PRE-attach known owners so the reconnect
// handshake (session_sync) — and any frame we push before it — has a channel
// waiting with no lost-frame gap.

/** Relay's online view of paired owners, maintained from presence pushes. */
const _peerPresenceOnline = new Set<string>();

/** Delay before the post-attach presence re-subscribe (review #1, PR #37).
 * At attach time — especially right after a FRESH pairing — the relay's
 * mesh-membership check (authorize_targets → is_authorized) may not know the
 * new owner yet (the app publishes its Owner blob only after pair_ok), so the
 * immediate subscribe_presence can be silently filtered. One retry after the
 * blob has propagated closes the gap. Test-controllable. */

/** (Re)subscribes to presence for every known owner (peers.json ∪ attached).
 * Idempotent — the relay replaces the subscriber's whole list. Best-effort:
 * called on relay connect and on every owner attach; the relay backfills a
 * `peer_online` push for targets that are already online. */
function _subscribeOwnerPresence(relay: RelayClient): void {
  void (async () => {
    try {
      const ids = new Set<string>(ext.activePeers.keys());
      try {
        for (const peer of await listPeers()) {
          if (!peer?.remote_epk) continue;
          try {
            ids.add(canonicalizeEd25519PublicKey(peer.remote_epk, "presence subscribe"));
          } catch { /* unparseable handle — can never match a relay peer id */ }
        }
      } catch { /* peers.json unreadable — attached owners still subscribed */ }
      if (ext.relay !== relay || ext.state !== "started") return; // stale lifecycle
      relay.sendControl({ type: "subscribe_presence", peers: [...ids] });
    } catch { /* best-effort — presence is an optimization, not a guarantee */ }
  })();
}

// ── Agent-chunk coalescing (perf 2026-08-21) ─────────────────────────────────
// The SDK emits text_delta at token rate (often 30-60/s while generating).
// Every agent_chunk is one signed frame, and the phone verifies each
// inbound frame with pure-Dart Ed25519 serialized in its arrival-order
// chain — bursts outrun verification (notably on the debug/JIT build) and
// streaming text visibly lags, catching up only when a tool call pauses
// the token stream. Coalescing deltas into ≤50ms frames cuts frame count
// 3-6x with no wire change (the delta is just longer); the app already
// paints on its own 16ms cadence, so granularity is imperceptible.
// Turn/tool/done/idle boundaries flush synchronously so
// text→tool→text→done ordering on the phone is preserved.
let _chunkPending = "";
let _chunkPendingTurn: string | null = null;
let _chunkFlushTimer: ReturnType<typeof setTimeout> | null = null;
/** Plan/172 — reply-start time of the text in [_chunkPending]: the SDK
 *  assistant-message timestamp captured when the window opened. One window
 *  never spans two LLM messages (every tool boundary flushes first), so the
 *  value is constant for the window. Rides on the flushed `agent_chunk` so a
 *  live row carries the same reply-start time its replay will. */
let _chunkPendingTs: number | null = null;
const CHUNK_COALESCE_MS = 50;

// Cumulative text of the in-flight turn (flushed frames + coalesced pending).
// Feeds _maybeResumeTurnForOwner (mid-run attach replay) and, since
// 2026-08-22, the `agent_done.text` reconciliation fallback.
// `ext.turnTextTurn` is the turn id this accumulator belongs to — kept SEPARATE
// from `_chunkPendingTurn` because the flush clears the pending turn on
// every 50ms window: keying the reset on it (the old code) wiped the
// cumulative text after EVERY flush, so replay/agent_done.text only ever
// saw the last coalescing window.
// (state moved to ext.turnText/ext.turnTextTurn — plan/143 — see extension-state.ts)

function _flushAgentChunks(): void {
  if (_chunkFlushTimer !== null) {
    clearTimeout(_chunkFlushTimer);
    _chunkFlushTimer = null;
  }
  const delta = _chunkPending;
  const turn = _chunkPendingTurn;
  const ts = _chunkPendingTs;
  _chunkPending = "";
  _chunkPendingTurn = null;
  _chunkPendingTs = null;
  if (delta === "" || turn === null) return;
  if (!_anyPeerActive()) return;
  _broadcastToActive({ type: "agent_chunk", in_reply_to: turn, delta, ...(ts !== null ? { ts } : {}) });
}

function _bufferAgentChunk(delta: string, turn: string): void {
  if (turn !== _chunkPendingTurn) {
    // Flush-window boundary (also a REAL turn boundary: steer/follow-up —
    // the old turn's pending text must land first so one frame never mixes
    // in_reply_to targets).
    _flushAgentChunks();
    _chunkPendingTurn = turn;
    _chunkPendingTs = ext.assistantMsgTs;
  }
  if (turn !== ext.turnTextTurn) {
    // REAL turn boundary only (flush windows don't clear ext.turnTextTurn):
    // cumulative text is per-turn.
    ext.turnTextTurn = turn;
    ext.turnText = "";
  }
  _chunkPending += delta;
  ext.turnText += delta;
  if (_chunkFlushTimer === null) {
    _chunkFlushTimer = setTimeout(() => {
      _chunkFlushTimer = null;
      _flushAgentChunks();
    }, CHUNK_COALESCE_MS);
  }
}

/**
 * Mid-run attach recovery (2026-08-21, follow-up to the PR #37 presence
 * work). agent_chunk / agent_done broadcasting is gated on
 * `ext.currentTurnId`, which is seeded ONLY by the input / user_message echo
 * paths. Two windows leave it null while a run is ACTIVE:
 *   (a) the turn started while NO peer was attached — the pi.on("input")
 *       handler returns before seeding when !_anyPeerActive();
 *   (b) the last owner went offline mid-turn — the no-owner cleanup nulls
 *       currentTurnId while the agent keeps generating.
 * In both, a (re)attaching owner received NOTHING live: chunks and even
 * agent_done stayed suppressed, so the response only appeared after a
 * session_sync replay (leave the chat and re-enter).
 *
 * On attach during an active run we therefore hydrate a synthetic turn id
 * when none is set (folding any stale coalesced pending under the dead id
 * into the catch-up), then replay the in-flight text so far to the NEW
 * channel only — other owners already have it live, and a broadcast would
 * duplicate the text on their screens.
 */
function _maybeResumeTurnForOwner(channel: PlainPeerChannel): void {
  if (!ext.agentRunActive) return;
  if (ext.currentTurnId === null) {
    ext.currentTurnId = `resume_${randomUUID()}`;
    // The pending tail (if any) belongs to the pre-hydration turn id; fold
    // it into the catch-up below instead of letting the 50ms timer re-send
    // it under the dead id.
    _chunkPending = "";
    if (_chunkFlushTimer !== null) {
      clearTimeout(_chunkFlushTimer);
      _chunkFlushTimer = null;
    }
    _chunkPendingTurn = null;
    _chunkPendingTs = null;
    // Adopt the hydrated id for the cumulative accumulator: the fallback
    // accumulate path (no turn id) grew `ext.turnText` without owning a turn;
    // post-attach buffering continues that SAME accumulator so
    // agent_done.text still covers the whole turn.
    ext.turnTextTurn = ext.currentTurnId;
  }
  const turn = ext.currentTurnId;
  // Catch-up = cumulative text minus the coalesced pending: the flush timer
  // delivers that tail to every active peer (this one included) right
  // after, preserving exact ordering with no duplication.
  const pending = _chunkPendingTurn === turn ? _chunkPending : "";
  const head =
    pending !== "" && ext.turnText.endsWith(pending)
      ? ext.turnText.slice(0, ext.turnText.length - pending.length)
      : ext.turnText;
  if (head !== "") {
    // Plan/145 (review, follow-up): replay the turn's ORIGINAL journaled
    // chunk frames when the ring still holds them — deltas concatenate to
    // exactly `head` (turnText minus the coalesced pending). Original stamps
    // keep EVERY owner's ledger consistent: a new-seq unicast head would
    // punch a hole into every other connected owner's stream (their next
    // frame gaps → they report → the journal replay hands them the head's
    // FULL text again → duplicate on a lossless connection). Replayed
    // originals carry the seqs those owners already have (drop as dups) and
    // fill the attaching owner's gaps in order through its gate.
    const turnChunks = ext.roomJournal.filter(
      (f) =>
        f.type === "agent_chunk" &&
        (f as { in_reply_to?: string }).in_reply_to === turn,
    );
    const covered =
      turnChunks.length > 0 &&
      turnChunks.map((f) => (f as { delta: string }).delta).join("") === head;
    if (covered) {
      for (const f of turnChunks) {
        try {
          channel.send(f);
        } catch {
          /* best-effort per channel */
        }
      }
    } else {
      // Journal can't cover the accumulated text (turn started with no
      // owner attached, or the ring rotated past the turn's start): fall
      // back to a stamped NEW-seq head. Safe for co-owners: any of them
      // gaps on its next frame, reports, and the replay UNDERFLOWS (the
      // ring no longer reaches its cursor) → sync_needed, never the head —
      // so the head text is never duplicated onto a connected owner.
      // Stamped so the attaching owner's gate dedups its later replay.
      // Plan/172 — the head may span several LLM messages (text → tool →
      // text while no owner was attached); `ts` names the latest one, the
      // closest reply-start the extension can report for a catch-up row.
      channel.send(
        _stampBroadcast({
          type: "agent_chunk",
          in_reply_to: turn,
          delta: head,
          ...(ext.assistantMsgTs !== null ? { ts: ext.assistantMsgTs } : {}),
        }),
      );
    }
  }
}

/**
 * Adds an owner's channel to `ext.activePeers`. Also updates the UX hint
 * `ext.peerShort` (last-attached shortid) so the footer + status can pick
 * a representative device when only one is connected.
 */
function _attachPeerChannel(appPeerId: string, channel: PlainPeerChannel): void {
  ext.activePeers.set(appPeerId, channel);
  ext.peerShort = appPeerId.slice(0, 8);
}

/** Detaches a single owner's channel + removes it from the map. Used by
 *  `_onPeerDisconnect`, `_cmdRevoke`, and the SelfRevoke callback. */
function _detachPeerChannel(
  appPeerId: string,
  opts?: { clearAwaiting?: boolean },
): void {
  const ch = ext.activePeers.get(appPeerId);
  if (!ch) return;
  try { ch.detach(opts); } catch { /* best-effort */ }
  ext.activePeers.delete(appPeerId);
  if (ext.peerShort === appPeerId.slice(0, 8)) {
    // Pick a different remaining peer for the UX hint, or clear when none.
    const next = ext.activePeers.keys().next().value;
    ext.peerShort = next ? next.slice(0, 8) : "";
  }
}

// ── Display-name helpers ──────────────────────────────────────────────────────

/**
 * Resolves the name this Pi shows to the mobile app and the relay's
 * `room_meta.name`. Single source of truth for "what does this Pi call
 * itself when talking to others".
 *
 * Resolution order:
 *   1. Broker-assigned name (when this Pi is on the local UDS mesh) — may
 *      carry a `#N` suffix from a name collision. Matches what other
 *      agents see, so the mobile UI shows the exact same string.
 *   2. `agent_name` from `<cwd>/.pi/remote-pi/config.json` — set by the
 *      wizard on first run; this is "the name the user configured".
 *   3. `defaultAgentName(cwd)` (parent/folder) — fallback when no config
 *      exists yet and the mesh hasn't been joined.
 *
 * Pre-2026-05-23 callers computed `cwd.split('/').slice(-2).join('/')`
 * inline at three different sites (pair_ok, room_meta, QR URI); this
 * helper consolidates them and lifts the user's configured name above
 * the raw cwd path.
 */
function _displayName(cwd: string): string {
  if (ext.meshNode) return ext.meshNode.name();
  const local = loadLocalConfig(cwd);
  return local.agent_name || defaultAgentName(cwd);
}

// ── Peer lookup helpers ───────────────────────────────────────────────────────

interface InspectedPeerRecord {
  readonly record: PeerRecord;
  readonly rawHandle: string;
  readonly runtimeKey: string | null;
}

function _rawOwnerFingerprint(rawValue: unknown): string {
  let fingerprintInput: string;
  if (typeof rawValue === "string") {
    fingerprintInput = rawValue;
  } else {
    try {
      const serialized = JSON.stringify(rawValue);
      const type = rawValue === null ? "null" : typeof rawValue;
      fingerprintInput = `${type}:${serialized ?? ""}`;
    } catch {
      fingerprintInput = `${typeof rawValue}:unserializable`;
    }
  }
  return createHash("sha256")
    .update(fingerprintInput, "utf8")
    .digest("hex")
    .slice(0, 8);
}

function _runtimeOwnerFingerprint(runtimeKey: string): string {
  try {
    return publicKeyFingerprint(
      decodeEd25519PublicKey(runtimeKey, "Owner runtime key"),
    );
  } catch {
    // Relay authentication guarantees canonical keys in production. This
    // fallback keeps diagnostics metadata-only at defensive/test boundaries.
    return _rawOwnerFingerprint(runtimeKey);
  }
}

function _inspectPeerRecord(record: unknown): InspectedPeerRecord | null {
  if (!record || typeof record !== "object") {
    const fingerprint = _rawOwnerFingerprint(record);
    console.warn(`[remote-pi] event=invalid_owner_record owner_fp=${fingerprint}`);
    return null;
  }

  const candidate = record as Partial<Record<keyof PeerRecord, unknown>>;
  const rawHandle = candidate.remote_epk;
  if (typeof rawHandle !== "string") {
    const fingerprint = _rawOwnerFingerprint(rawHandle);
    console.warn(`[remote-pi] event=invalid_owner_record owner_fp=${fingerprint}`);
    return null;
  }

  const safeRecord: PeerRecord = {
    name: typeof candidate.name === "string" ? candidate.name : "Unknown Owner",
    remote_epk: rawHandle,
    paired_at: typeof candidate.paired_at === "string" ? candidate.paired_at : "",
  };
  try {
    const runtimeKey = canonicalizeEd25519PublicKey(
      rawHandle,
      "stored Owner public key",
    );
    return { record: safeRecord, rawHandle, runtimeKey };
  } catch {
    const fingerprint = _rawOwnerFingerprint(rawHandle);
    console.warn(`[remote-pi] event=invalid_owner_record owner_fp=${fingerprint}`);
    return { record: safeRecord, rawHandle, runtimeKey: null };
  }
}

function _reportRevocationByFingerprint(canonicalOwnerPubkey: string): void {
  const fingerprint = _runtimeOwnerFingerprint(canonicalOwnerPubkey);
  ext.pi?.sendMessage({
    customType: "remote-pi:mesh-revoked",
    content:
      `🔒 Revoked by Owner ${fingerprint}…\n\n` +
      `The mobile app for this Owner removed this PC from the mesh. ` +
      `Re-pair via /remote-pi pair if this was unexpected.`,
    display: true,
  });
}

function _revokeActiveOwnerRuntime(canonicalOwnerPubkey: string): void {
  clearAwaitingForPeer(canonicalOwnerPubkey);
  if (!ext.activePeers.has(canonicalOwnerPubkey)) return;
  _refreshPairingsCache();
  _detachPeerChannel(canonicalOwnerPubkey, { clearAwaiting: true });
  _refreshFooter();
  _reportRevocationByFingerprint(canonicalOwnerPubkey);
}

async function _findKnownPeer(appPeerIdStd: string): Promise<PeerRecord | null> {
  let runtimeKey: string;
  try {
    runtimeKey = canonicalizeEd25519PublicKey(appPeerIdStd, "Relay Owner key");
  } catch {
    return null;
  }
  for (const record of await listPeers()) {
    const inspected = _inspectPeerRecord(record);
    if (inspected?.runtimeKey === runtimeKey) return inspected.record;
  }
  return null;
}

// ── Transition helpers ────────────────────────────────────────────────────────

/**
 * Full teardown: stop listener, detach channel, close relay → idle.
 *
 * `byeReason` (optional): when present and the channel is up, sends a
 * `{type:"bye", reason}` to the app before detaching so it sees offline
 * immediately instead of waiting ~50s for a ping miss. Fire-and-forget —
 * if the WS already failed (e.g., `relay.on("close")` callback) skip it
 * by omitting the reason; app falls back to ping miss naturally.
 */
function _goIdle(byeReason?: import("./protocol/types.js").ByeReason): void {
  ext.rootLifecycleGeneration += 1;
  ext.relayLifecycleGeneration += 1;

  // Broadcast bye to every still-attached owner so each app surfaces
  // "offline" immediately instead of waiting ~50s for a ping miss.
  // Flush any coalesced agent text first — up to 50ms of a turn's tail
  // would otherwise vanish on stop/idle.
  _flushAgentChunks();
  if (byeReason && ext.state !== "idle" && _anyPeerActive()) {
    _broadcastToActive({ type: "bye", reason: byeReason });
  }

  // Cancel any pending reconnect attempt. Critical: /remote-pi stop must
  // win the race against a scheduled reconnect.
  if (ext.reconnectTimer !== null) {
    clearTimeout(ext.reconnectTimer);
    ext.reconnectTimer = null;
  }
  ext.reconnectAttempt = 0;
  // Same for a pending initial-connect retry: stop wins over the retry loop
  // (upstream #128).
  if (ext.initialConnectRetryTimer !== null) {
    clearTimeout(ext.initialConnectRetryTimer);
    ext.initialConnectRetryTimer = null;
  }
  ext.initialConnectRetryAttempt = 0;

  ext.stopAutoListener?.();
  ext.stopAutoListener = null;

  if (ext.queuedItems.length > 0) _resetQueuedItems({ broadcast: true });

  // Tear down every per-owner channel and clear the map (including any
  // awaiting request timers so stopped sessions never log `frame-no-reply`).
  for (const ch of ext.activePeers.values()) {
    try { ch.detach({ clearAwaiting: true }); } catch { /* best-effort */ }
  }
  clearAllAwaiting();
  ext.activePeers.clear();
  _peerPresenceOnline.clear(); // stale relay's view — resubscribed on next start
  // Plan/190 — no owner can answer now: a headless dialog starts its grace period.
  ext.uiMirror?.ownersChanged();
  ext.peerShort = "";
  ext.currentTurnId = null;
  // Plan/134 — a stop/teardown kills any prompt with the run. The relay is
  // already torn down below, so this is a LOCAL reset only (the next start's
  // hello must not replay a stale true). Plan/137 — reset BOTH sources.
  if (ext.myRoomMeta?.waiting_for_input === true) {
    ext.myRoomMeta = { ...ext.myRoomMeta, waiting_for_input: false };
  }
  ext.waitingSdkInput = false;
  ext.waitingBridgeFlow = false;
  ext.pendingReceivedImagePreviews.length = 0;
  ext.pendingSteers = [];
  // Review F2 — none of these runs now: their ids go with them.
  _forgetHandledMessages([...ext.pendingFollowUps, ...ext.heldUserMessages]);
  ext.pendingFollowUps = [];
  // Plan/189 — a stop ends this remote session: nothing held is handed over later.
  _forgetHeldUserMessages();
  ext.lastConsumedSteerText = null;
  _resetQueuedItems();

  // Invalidate async producers and bridge ownership before closing the host
  // Relay. A synchronous/delayed close callback must observe stale identity.
  const producer = ext.selfRevoke;
  ext.selfRevoke = null;
  ext.selfRevokeEpoch += 1;
  ext.selfRevokeTopologyReadyEpoch = -1;
  ext.selfRevokeTopology = null;
  producer?.stop();

  ext.meshNode?.detachBridge();

  const relay = ext.relay;
  ext.relay = null;
  ext.relayUrl = null;
  relay?.close();

  // Preserve ext.sessionStartedAt + ext.messageBuffer across stop/start cycles.
  // The Pi agent session outlives the relay connection — `message_end` keeps
  // firing for terminal turns even while idle, and the buffer must survive
  // so those turns appear in the next session_sync. Only a Pi process
  // restart resets these (init-time values).

  ext.state = "idle";
  _refreshFooter();
  _emitRelayState();  // → disconnected
}

/**
 * Called when the relay WS closes unexpectedly (network drop, relay restart,
 * etc.). Does a **partial** teardown — keeps `ext.sessionStartedAt`, `ext.messageBuffer`,
 * `ext.relayUrl`, `ext.cachedEd25519`, `ext.peerShort` so the session can resume on
 * reconnect — and schedules an `_attemptReconnect`.
 *
 * Peer (app) reconnect after a successful relay reconnect is handled by the
 * existing auto-listener via `peers.json` lookup, so we don't need to track
 * the prior peer here; we just go back to `started` and wait.
 */
function _onRelayClose(closedRelay: RelayClient): void {
  if (ext.relay !== closedRelay) return; // delayed close from a replaced Relay
  if (ext.state === "idle") return;  // already torn down (e.g. /remote-pi stop)
  _relayLog(ext.myRoomId, "relay-closed");

  ext.relayLifecycleGeneration += 1;
  ext.stopAutoListener?.();
  ext.stopAutoListener = null;
  stopGitRefresh(); // Plan/107b — halt room_meta.git polling until reconnect

  // Detach every per-owner channel — relay is gone, none can route. The
  // auto-listener re-attaches owners after `_attemptReconnect` succeeds
  // (via the same known-peer + pair_request paths used on first connect).
  for (const ch of ext.activePeers.values()) {
    try { ch.detach(); } catch { /* best-effort */ }
  }
  if (ext.queuedItems.length > 0) _resetQueuedItems({ broadcast: true });
  ext.activePeers.clear();
  _peerPresenceOnline.clear(); // stale relay's view — resubscribed on reconnect
  ext.peerShort = "";
  ext.currentTurnId = null;
  ext.pendingSteers = [];
  // Plan/189 — the phone saw these follow-ups echoed as delivered. They are
  // not lost with the relay: the turn they wait for still ends, and its end
  // hands them over (the drain needs no relay). Only `_goIdle` forgets them.
  ext.lastConsumedSteerText = null;
  _resetQueuedItems();

  ext.relay = null;  // ext.relayUrl preserved for retry

  // Cross-PC routing relies on ext.relay; bring it down. Will be re-instated
  // by _attemptReconnect on success.
  ext.meshNode?.detachBridge();

  ext.state = "started";
  _refreshFooter();
  _emitRelayState();  // → reconnecting

  const reconnectUrl = ext.relayUrl;
  if (reconnectUrl) {
    _scheduleReconnect(ext.relayLifecycleGeneration, reconnectUrl);
  }
}

function _isCurrentReconnect(
  lifecycleGeneration: number,
  url: string,
): boolean {
  return (
    lifecycleGeneration === ext.relayLifecycleGeneration &&
    ext.state === "started" &&
    ext.relay === null &&
    ext.relayUrl === url
  );
}

function _scheduleReconnect(
  lifecycleGeneration: number,
  url: string,
): void {
  if (ext.reconnectTimer !== null) return;  // already scheduled
  if (!ext.cachedEd25519) return;  // can't reconnect without the cached identity
  if (!_isCurrentReconnect(lifecycleGeneration, url)) return;

  const idx = Math.min(ext.reconnectAttempt, RECONNECT_BACKOFFS_MS.length - 1);
  const delay = RECONNECT_BACKOFFS_MS[idx]!;
  ext.reconnectAttempt += 1;

  // The timer belongs to the lifecycle that scheduled it. Re-check that exact
  // generation + URL before constructing a candidate so a dequeued old timer
  // cannot act on a newer stop/start lifecycle.
  ext.reconnectTimer = setTimeout(() => {
    ext.reconnectTimer = null;
    if (!_isCurrentReconnect(lifecycleGeneration, url)) return;
    void _attemptReconnect(lifecycleGeneration, url);
  }, delay);
}

/**
 * Retry loop for a FAILED INITIAL `relay.connect()` (upstream #128 port).
 * The close-driven reconnect path (`_scheduleReconnect` / `_onRelayClose`)
 * only exists once a connection was established; before that, a boot-time
 * DNS/TUN race or a briefly-down relay stranded daemons offline until a
 * manual restart — `remote-pi daemon status` reported "running" but no
 * WebSocket ever existed. Re-entering `_cmdStart` as a whole — instead of
 * publishing a relay-less "started" state into the close-driven reconnect
 * path — keeps every post-connect invariant (SelfRevoke producer,
 * `sessionStartedAt` seeding, listeners, bridge attach) identical to a user
 * re-running `/remote-pi`. `/remote-pi pair`'s auto-bootstrap uses the same
 * direct `_cmdStart` call, so this is a supported entry.
 *
 * Invalidation mirrors `_scheduleReconnect`: `_goIdle` (stop/relay-off) and
 * any newer `_cmdStart` bump `ext.relayLifecycleGeneration`, which a stale
 * timer observes before acting; `session_shutdown` additionally sets
 * `ext.disposed`. `ctx` is captured the way a user re-running the command
 * would re-supply it; daemon ctxs (`_headlessUi`) are stable for the process
 * lifetime.
 */
function _scheduleInitialConnectRetry(
  lifecycleGeneration: number,
  ctx: Pick<ExtensionContext, "ui" | "cwd">,
): void {
  if (ext.initialConnectRetryTimer !== null) return; // already scheduled

  const idx = Math.min(ext.initialConnectRetryAttempt, RECONNECT_BACKOFFS_MS.length - 1);
  const delay = RECONNECT_BACKOFFS_MS[idx]!;
  ext.initialConnectRetryAttempt += 1;

  ext.initialConnectRetryTimer = setTimeout(() => {
    ext.initialConnectRetryTimer = null;
    if (lifecycleGeneration !== ext.relayLifecycleGeneration) return; // stopped/replaced
    if (ext.disposed || ext.state !== "idle" || ext.relay !== null) return;
    void _cmdStart(ctx);
  }, delay);
}

async function _attemptReconnect(
  lifecycleGeneration: number,
  url: string,
): Promise<void> {
  if (!ext.cachedEd25519) return;
  if (!_isCurrentReconnect(lifecycleGeneration, url)) return;

  const edKp = ext.cachedEd25519;
  // ext.relayUrl is stored in canonical http(s):// form — convert at the
  // WS boundary, same as _cmdStart.
  const relay = new RelayClient(toWebSocketUrl(url), edKp);

  try {
    // Replay the same room identity from _cmdStart. Without this the relay
    // would log this WS as a default-room peer and the app would see a
    // phantom "legacy session" appear (regression of plano 17 + 18).
    //
    // PR #71 review — re-seed the slot fields from the registry BEFORE the
    // replay: the registry is the durable truth and may have moved on while
    // we were offline (e.g. a manual ref applied via the device daemon's
    // registry-only path). The seed takes max(registry, current) for the
    // counters and returns the registry's gh_ref only when one EXISTS — a
    // registry without a ref keeps our cached one (our own applies always
    // sync meta + registry together, so divergence means an offline update).
    if (ext.myRoomId) {
      const reseeded = _seedSessionSlotFromRegistry(ext.myRoomId);
      if (ext.myRoomMeta && reseeded && !sameRef(ext.myRoomMeta.gh_ref ?? null, reseeded)) {
        ext.myRoomMeta = { ...ext.myRoomMeta, gh_ref: reseeded };
      }
      if (ext.myRoomMeta && (ext.statsTurns > 0 || ext.statsUserMsgs > 0)) {
        ext.myRoomMeta = { ...ext.myRoomMeta, stats: { turns: ext.statsTurns, user_msgs: ext.statsUserMsgs } };
      }
    }
    _relayLog(ext.myRoomId, "reconnect-attempt", url);
    await relay.connect({
      ...(ext.myRoomId ? { roomId: ext.myRoomId } : {}),
      ...(ext.myRoomMeta ? { roomMeta: ext.myRoomMeta } : {}),
    });
    // Plan/140 — reconnects refresh the keeper registry's lastSeen too.
    if (ext.myRoomId) _registerRoomForKeeper(process.cwd(), ext.myRoomId);
    _relayLog(ext.myRoomId, "reconnect-ok", url);
  } catch (err) {
    // A reconnect candidate stays local until publication; every rejected
    // candidate is deterministically closed before stale-return or retry.
    try { relay.close(); } catch { /* best-effort rejected candidate cleanup */ }
    _relayLog(ext.myRoomId, "reconnect-failed", String(err));
    if (!_isCurrentReconnect(lifecycleGeneration, url)) return;
    _scheduleReconnect(lifecycleGeneration, url);
    return;
  }

  if (!_isCurrentReconnect(lifecycleGeneration, url)) {
    try { relay.close(); } catch { /* best-effort stale candidate cleanup */ }
    return;
  }

  ext.relay = relay;
  ext.reconnectAttempt = 0;

  relay.on("close", () => _onRelayClose(relay));
  ext.stopAutoListener = _installAutoListener(relay);
  startGitRefresh(); // Plan/107b — resume room_meta.git polling

  // Plan/25 Wave B/C: relay is back; bring cross-PC routing back online.
  _attachBridgeIfReady();

  // Plan/32 — re-sync the cached room_meta (esp. `working`) to subscribers.
  // Closes the race where a turn_start fired during the disconnect window
  // (cached locally but never pushed) leaves the Home dot green.
  _republishRoomMeta();

  // ext.state stays "started"; peer reconnect (if previously paired) flows
  // through _installAutoListener → _findKnownPeer → _promoteToPaired
  // automatically when the app sends any inner.
  _emitRelayState();
}

// ── Relay state event + transparent control channel (Cockpit toggle) ─────────

/** Current relay connectivity, derived from `ext.state` + `ext.relay`. */
function _relayStatus(): RelayConnectivity {
  if (_getState() === "idle") return "disconnected";
  return ext.relay ? "connected" : "reconnecting";
}

/**
 * Emit the `remote-pi:relay-state` custom message so an RPC client (Cockpit)
 * can render a relay on/off indicator. Pure data (`display:false`) — never
 * shown in the transcript. De-duped on the connectivity value; pass
 * `force=true` to answer an explicit `relay:status` query regardless.
 */
function _emitRelayState(force = false): void {
  const status = _relayStatus();
  if (!force && status === ext.lastRelayStatus) return;
  ext.lastRelayStatus = status;
  // This can run inside a WebSocket 'close' callback (via _onRelayClose). After a
  // session replacement (newSession/fork/switchSession/reload) a captured
  // `ext.pi` can be stale, and `assertActive` throws synchronously inside
  // `sendMessage`. An uncaught throw from a WS event callback becomes a
  // process-level uncaughtException and exits pi. Swallow it here: the next
  // relay-state change re-emits, so connectivity is eventually consistent (upstream #55).
  try {
    ext.pi?.sendMessage({
      customType: "remote-pi:relay-state",
      content: `Relay ${status}`,
      details: {
        status,
        connected: status === "connected",
        ...(ext.relayUrl ? { relayUrl: ext.relayUrl } : {}),
        ...(ext.myRoomId ? { room: ext.myRoomId } : {}),
      },
      display: false,
    }, { triggerTurn: false });
  } catch {
    // ext.pi stale (session replaced) or extension runtime not yet bound.
  }
}

/** Minimal ctx for relay start/stop driven by a control message (no command
 *  ctx is available in the `input` hook). cwd matches the daemon's launch dir,
 *  so the derived relay room is identical to the one `_cmdStart` first used. */
function _controlCtx(): Pick<ExtensionContext, "ui" | "cwd"> {
  return {
    ui: _headlessUi(),
    cwd: process.cwd(),
  } as unknown as Pick<ExtensionContext, "ui" | "cwd">;
}

/**
 * `ui.notify` for headless contexts (daemon auto-init + control channel). There
 * is no TUI, and the RPC client (Cockpit) already gets everything it needs via
 * structured events (`remote-pi:relay-state`, `remote-pi:name-assigned`,
 * room_meta) — so routine INFO chatter would just pollute the client's captured
 * stderr. We drop info and forward only warnings/errors (kept for the
 * supervisor's journal / genuine failures). The interactive Pi keeps its normal
 * footer/notify path — this only affects headless ctxs.
 */
function _headlessUi(): { notify: (msg: string, type?: "info" | "warning" | "error") => void } {
  return {
    notify: (msg: string, type?: "info" | "warning" | "error") => {
      if (type === "warning" || type === "error") process.stderr.write(`${msg}\n`);
    },
  };
}

/**
 * Handle a transparent control command from an RPC client (Cockpit), received
 * as a `CTRL_PREFIX`-tagged input the `input` hook swallowed. Toggles the relay
 * WITHOUT leaving the local mesh (relay-only: `_cmdStart` up / `_goIdle` down),
 * then emits the fresh state. `relay:status` just re-emits (no change) so the
 * client can sync its button after (re)attaching to the RPC stream.
 */
export async function _handleControl(cmd: string): Promise<void> {
  // `rename:<new-name>` carries an argument, so it's matched before the
  // fixed-verb switch. Renames the agent live (broker re-register + relay room
  // swap) WITHOUT restarting the process or losing the SDK session.
  if (cmd.startsWith("rename:")) {
    await _renameAgent(cmd.slice("rename:".length).trim());
    return;
  }
  switch (cmd) {
    case "relay:on":
      if (_getState() === "idle") await _cmdStart(_controlCtx());
      _emitRelayState(true);
      return;
    case "relay:off":
      if (_getState() !== "idle") _goIdle("peer_stop");
      else {
        ext.rootLifecycleGeneration += 1;
        ext.relayLifecycleGeneration += 1;
      }
      _emitRelayState(true);
      return;
    case "relay:toggle":
      if (_getState() === "idle") await _cmdStart(_controlCtx());
      else _goIdle("peer_stop");
      _emitRelayState(true);
      return;
    case "relay:status":
      _emitRelayState(true);
      return;
    default:
      // Unknown control verb — ignore (forward-compat: a newer client may send
      // verbs an older extension doesn't know).
      return;
  }
}

/**
 * Rename the agent LIVE (plan/38/41), without restarting the process or losing
 * the SDK session/conversation. Touches two layers:
 *   1. **Broker (mesh)**: `MeshNode.rename` does a soft leave+rejoin → new
 *      address `<cwd>@<newName>` (broker may add `#N` on a same-(cwd,name)
 *      collision — we use the assigned result).
 *   2. **Relay room (App↔Pi)**: the room is keyed by `(cwd, name)`, so the new
 *      name = a new room. We cycle the relay (`_goIdle` → `_cmdStart`) so the
 *      room follows; the app re-keys the conversation onto the new tile (the
 *      inherent cost of room-per-name). Skipped when the relay was off.
 * Finally re-emits `remote-pi:name-assigned` so the Cockpit updates its label.
 *
 * The explicit name IS persisted (decision E only skips the runtime `#N`).
 */
async function _renameAgent(newName: string): Promise<void> {
  if (!newName) return;  // empty rename → no-op
  const ctx = _controlCtx();
  const cwd = process.cwd();
  saveLocalConfig(cwd, { agent_name: newName });

  if (!ext.meshNode) {
    // Not on the mesh yet — config persisted; applies on the next join.
    return;
  }

  // Relay room is derived from the name → cycle it so it follows. Tear down
  // first (also detaches the bridge) so the broker re-register below starts
  // clean; bring it back up after with the new name.
  const wasStarted = _getState() !== "idle";
  if (wasStarted) _goIdle("peer_stop");

  let assigned = newName;
  try {
    assigned = await ext.meshNode.rename(newName);  // broker soft rejoin
  } catch (err) {
    ctx.ui.notify(`[remote-pi] rename failed: ${String(err)}`, "error");
  }

  if (wasStarted && !ext.disposed) await _cmdStart(ctx);  // relay back up → roomIdFor(cwd, assigned)

  ext.pi?.sendMessage({
    customType: "remote-pi:name-assigned",
    content: assigned === newName
      ? `Mesh name: ${assigned}`
      : `Mesh name reassigned: "${newName}" → "${assigned}" (collision)`,
    details: { requested: newName, assigned, changed: assigned !== newName },
    display: false,
  }, { triggerTurn: false });
}

/**
 * Per-owner disconnect callback. Fires when one specific owner's channel
 * detaches (e.g. relay told us the peer is gone). Other owners' channels
 * keep running — relay stays "started".
 *
 * Exported so tests can trigger the disconnect path for a specific peer.
 *
 * Backward-compat: a no-arg call (legacy tests / pre-W2D callers) falls
 * back to detaching the most recently attached peer, mirroring the old
 * singleton semantics.
 */
export function _onPeerDisconnect(appPeerId?: string): void {
  if (ext.state === "idle") return;
  const target = appPeerId ?? [...ext.activePeers.keys()].pop();
  if (!target) return;
  if (!ext.activePeers.has(target)) return;

  _detachPeerChannel(target);
  // Plan/190 — with the last owner gone, a headless dialog nobody sees starts
  // its auto-cancel grace period (armed again while any owner is attached).
  ext.uiMirror?.ownersChanged();
  if (_anyPeerActive()) {
    // Other owners still attached — keep ext.currentTurnId so they continue
    // seeing the in-flight agent stream.
    _refreshFooter();
    return;
  }

  // No owner left. Conservatively clear the turn so the next pair_request
  // starts cleanly.
  ext.currentTurnId = null;
  _refreshFooter();
  _safeNotify("[remote-pi] All app peers disconnected, listening for reconnect", "info");
  // Auto-listener stays up — same listener catches the reconnect on any peer.
}

/**
 * Attaches a new owner channel to the multi-owner set. Replaces the
 * pre-W2D singleton `_promoteToPaired` which set `ext.state = "paired"` and
 * a single `_peerChannel`. The relay state remains `started`; pairing
 * status is derived from `ext.activePeers.size`.
 *
 * Idempotent for the same `appPeerId` (re-attaching tears down the prior
 * channel and installs a fresh one — covers reconnect from the same
 * device without leaking listeners).
 */
function _attachOwner(
  relay: RelayClient,
  appPeerId: string,
  peerName: string,
  firstInner?: ClientMessage,
): PlainPeerChannel {
  const peerShort = appPeerId.slice(0, 8);

  // Drop any stale channel for this owner before re-attaching.
  if (ext.activePeers.has(appPeerId)) _detachPeerChannel(appPeerId);

  // Prefer always-fresh session_start ctx for async relay routing — `ext.lastCtx`
  // is a captured command ctx that goes stale after session replacement (#55).
  const channel = new PlainPeerChannel(
    relay,
    appPeerId,
    ext.myRoomId ?? undefined,
    (msg) => _routeClientMessageFrom(channel, msg, (_liveCtx() as typeof _noopCtx) ?? _noopCtx),
    () => _onPeerDisconnect(appPeerId),
    _innerSigPolicy(),
    _frameTrace(peerShort),
  );

  _attachPeerChannel(appPeerId, channel);
  _refreshFooter();
  // Mid-run attach: make sure the fresh owner sees the in-flight response
  // (hydrates a turn id when none is seeded and replays the text so far).
  _maybeResumeTurnForOwner(channel);
  // Plan/137 — replay ask_user flows still awaiting an answer to the fresh
  // channel. The bridge's `started` broadcast fires exactly once; an owner
  // attaching later (reconnect, app relaunch, zombie-socket replacement)
  // never saw it, and waiting for their session_sync leaves the ask_user tool
  // call spinning with no sheet in the gap. Same per-sender rationale as the
  // session_sync replay: owners attached earlier already got the live frame.
  for (const req of ext.extensionUiBridge?.pendingRequests() ?? []) {
    try { channel.send(req); } catch { /* best-effort per frame */ }
  }
  // Plan/190 — same replay for dialogs the mirror has open (a confirm that
  // opened on the desktop, or headless while nobody was attached).
  for (const req of ext.uiMirror?.pendingRequests() ?? []) {
    try { channel.send(req); } catch { /* best-effort per frame */ }
  }
  // Somebody can see a headless dialog now: stop its auto-cancel countdown.
  ext.uiMirror?.ownersChanged();
  // New owner attached → widen the presence subscription so we learn when
  // THIS peer goes offline (send path skips dead dests instead of signing
  // frames the relay will drop). Idempotent server-side (list replace).
  _subscribeOwnerPresence(relay);
  // Review #1 (PR #37): the immediate subscribe can be filtered by the relay's
  // mesh-membership gate when the pairing is FRESH (the app publishes its
  // Owner blob only after pair_ok) — retry once after propagation settles.
  // Generation-guarded so a stopped/replaced relay never triggers it.
  {
    const gen = ext.relayLifecycleGeneration;
    setTimeout(() => {
      if (
        !ext.disposed &&
        ext.state === "started" &&
        ext.relay === relay &&
        ext.relayLifecycleGeneration === gen
      ) {
        _subscribeOwnerPresence(relay);
      }
    }, ext.presenceResubscribeMs);
  }

  _safeNotify(
    `[remote-pi] Owner attached: peer=${peerShort}, name=${peerName} ` +
    `(${ext.activePeers.size} active)`,
    "info",
  );

  if (firstInner) {
    // The PlainPeerChannel listener fired on the same line that triggered
    // attachment in some flows; we route explicitly here too to ensure the
    // inner reaches the handler exactly once.
    void firstInner;
  }
  return channel;
}

// ── Auto-listener ─────────────────────────────────────────────────────────────
//
// Installed while in 'started' state. Decodes the outer envelope as
// base64(JSON) and dispatches per sender peer_id:
//   • Sender already in `ext.activePeers` → ignored here (the per-owner
//     PlainPeerChannel listens on the same relay event and handles its own
//     traffic via its `remotePeerId` filter)
//   • `pair_request` from a new peer → validate token, persist peer, send
//     pair_ok/pair_error, attach a new channel
//   • Non-pair message from a known peer (peers.json) without an active
//     channel yet → attach + route the inner (reconnect path)
//   • Anything else (unknown peer + non-pair) → emit `error: unknown_peer`

/**
 * Security fix 2026-08 — inner-envelope signature policy for channels created
 * by this process. Signs outbound, verifies inbound, ratchets peers.json.
 * Returns undefined when the cached keypair isn't available yet (pre-start).
 *
 * The enforcement ratchet is an in-memory map so delivery decisions stay
 * synchronous (a per-frame file read would break same-tick replies). Warmed
 * once at policy creation; flipped in-memory the moment a valid signature is
 * verified, and persisted to peers.json best-effort.
 */
const _signingRatchet = new Map<string, boolean>();
let _signingRatchetWarm = false;

let _ratchetWarmPromise: Promise<void> | null = null;

function _warmSigningRatchet(): void {
  if (_signingRatchetWarm || _ratchetWarmPromise) return;
  _signingRatchetWarm = true;
  // PR #25 review #2: the ratchet must be LOADed before any unsigned-frame
  // decision is made — an async gap here reopens the strip/forge window for
  // persisted peers right after restart. Auto-listener entry awaits this.
  _ratchetWarmPromise = (async () => {
    try {
      const peers = await listPeers();
      for (const peer of peers) {
        if (peer?.signing !== true) continue;
        // PR #24 follow-up (#3): key the ratchet by the CANONICAL spelling —
        // peers.json preserves raw handles (possibly base64url) while the
        // relay asserts standard base64. Raw-keyed entries would never match
        // at verify time and the ratchet would silently vanish on restart.
        try {
          _signingRatchet.set(
            canonicalizeEd25519PublicKey(peer.remote_epk, "stored Owner public key"),
            true,
          );
        } catch {
          // Unparseable handle — cannot match any relay peer id; skip.
        }
      }
    } catch {
      _signingRatchetWarm = false; // retry on next policy creation
      _ratchetWarmPromise = null;
    }
  })();
}

/** Awaits the ratchet warm-up (instant when already loaded). Every inbound
 *  unsigned-frame decision waits here — closes the restart race (#25 #2). */
function _awaitRatchetWarm(): Promise<void> {
  _warmSigningRatchet();
  return _ratchetWarmPromise ?? Promise.resolve();
}

/** Peers that demonstrated v2 (verified sig2) — v1-only from them drops. */
const _peerV2 = new Map<string, boolean>();

/** Policy-level replay dedup, per peer, bounded LRU (survives reconnects —
 *  PR #25 review #3). */
const _seenIdsByPeer = new Map<string, string[]>();
const _seenIdsByPeerSet = new Map<string, Set<string>>();
const SEEN_IDS_PER_PEER = 2048;

function _seenIdFor(peerId: string, id: string): boolean {
  let order = _seenIdsByPeer.get(peerId);
  let set = _seenIdsByPeerSet.get(peerId);
  if (!order || !set) {
    order = [];
    set = new Set();
    _seenIdsByPeer.set(peerId, order);
    _seenIdsByPeerSet.set(peerId, set);
  }
  if (set.has(id)) return true;
  if (order.length >= SEEN_IDS_PER_PEER) {
    const oldest = order.shift();
    if (oldest !== undefined) set.delete(oldest);
  }
  order.push(id);
  set.add(id);
  return false;
}

/** Test-only: clears the module-level signature-ratchet/v2/dedup state so
 *  suite tests don't share replay-dedup entries (each test re-pairs the same
 *  peer id with the same message ids). */
export function _resetInnerSigStateForTest(): void {
  _signingRatchet.clear();
  _signingRatchetWarm = false;
  _ratchetWarmPromise = null;
  _peerV2.clear();
  _seenIdsByPeer.clear();
  _seenIdsByPeerSet.clear();
}

function _innerSigPolicy() {
  const kp = ext.cachedEd25519;
  if (!kp) return undefined;
  _warmSigningRatchet();
  return {
    keypair: kp,
    ownPeerId: Buffer.from(kp.publicKey).toString("base64"),
    now: () => Date.now(),
    requiresSignature: (peerId: string) => _signingRatchet.get(peerId) === true,
    peerV2: (peerId: string) => _peerV2.get(peerId) === true,
    seenId: (peerId: string, id: string) => _seenIdFor(peerId, id),
    onSignaturePresent: (peerId: string) => {
      // Flip in-memory synchronously (review #4 — close the async gap before
      // verification completes). Persisting waits for a VALID v2 signature:
      // a present-but-garbage sig flips only the in-memory flag, which is
      // equivalent to the relay stripping future sigs — no new power.
      _signingRatchet.set(peerId, true);
    },
    onV2Verified: (peerId: string) => {
      _peerV2.set(peerId, true);
    },
    onSignatureVerified: (peerId: string) => {
      void markPeerSigning(peerId).catch(() => {
        // Best-effort persist — the in-memory flag already enforces for this
        // process; peers.json catches up on the next verified frame or restart.
      });
    },
  };
}

/** Verdict for auto-listener paths (pair_request + reconnect). */
type InboundOuterVerdict =
  | { ok: true; version: 1 | 2 }
  | { ok: false; reason: "policy" | "downgrade" | "unsigned"; detail?: string };

/**
 * Verifies an inbound outer envelope for the paths that bypass a live
 * PlainPeerChannel (pair_request + reconnect, both in the auto-listener).
 * Dual-sig scheme: `sig2` strict v2 (dest + ts), `sig`-only = legacy v1
 * (dropped when the peer is v2-ratcheted — downgrade strip). Callers MUST
 * have awaited [_awaitRatchetWarm] before calling this (restart race #2).
 */
function _verifyInboundOuter(
  peer: string,
  ct: string,
  sig: string | undefined,
  sig2: string | undefined,
  ts: unknown,
): InboundOuterVerdict {
  const policy = _innerSigPolicy();
  if (!policy) return { ok: true, version: 1 }; // pre-start — legacy behavior
  const hasSig2 = typeof sig2 === "string" && sig2.length > 0;
  const hasSig = typeof sig === "string" && sig.length > 0;
  if (hasSig2 || hasSig) policy.onSignaturePresent(peer);
  if (hasSig2) {
    const verdict = verifyInnerDual(peer, policy.ownPeerId, ct, sig, sig2, ts, policy.now());
    if (!verdict.ok) return { ok: false, reason: "policy", detail: verdict.reason };
    policy.onV2Verified(peer);
    policy.onSignatureVerified(peer);
    return { ok: true, version: 2 };
  }
  if (hasSig) {
    if (policy.peerV2(peer)) return { ok: false, reason: "downgrade" }; // downgrade strip
    const verdict = verifyInnerDual(peer, policy.ownPeerId, ct, sig, undefined, undefined, policy.now());
    if (!verdict.ok) return { ok: false, reason: "policy", detail: verdict.reason };
    return { ok: true, version: 1 };
  }
  return policy.requiresSignature(peer) ? { ok: false, reason: "unsigned" } : { ok: true, version: 1 };
}

function _traceAutoDrop(
  appPeerId: string,
  reason: FrameDropReason,
  detail: string | undefined,
  bytes: number,
): void {
  _frameTrace(appPeerId.slice(0, 8))({
    kind: "drop",
    reason,
    ...(detail ? { detail } : {}),
    bytes,
  });
}

/** Signs a raw outer envelope body when the cached keypair is available. */
function _signedOuterBody(
  peer: string,
  ct: string,
): Record<string, string | number> {
  const kp = ext.cachedEd25519;
  if (!kp) return { peer, ct };
  // Dual-sign (PR #25 review #1): v1 `sig` keeps legacy recipients verifying;
  // v2 `sig2`+`ts` carries the recipient binding + replay window.
  const ts = Date.now();
  return {
    peer,
    ct,
    ts,
    sig: signInnerCt(kp.secretKey, ct),
    sig2: signInnerCtV2(kp.secretKey, peer, ts, ct),
  };
}

function _installAutoListener(relay: RelayClient): () => void {
  const listenerGeneration = ext.relayLifecycleGeneration;
  const hasListenerAuthority = (): boolean =>
    !ext.disposed &&
    ext.state === "started" &&
    ext.relay === relay &&
    ext.relayLifecycleGeneration === listenerGeneration;
  const onMsg = async (line: string) => {
    let outer: { peer?: string; ct?: string; sig?: string; sig2?: string; ts?: unknown; type?: string };
    try { outer = JSON.parse(line) as { peer?: string; ct?: string; sig?: string }; }
    catch { return; }

    // ── Presence pushes (plano 12; owner-presence fix 2026-08-21) ──
    // Control frames from the relay — no `ct`, so the envelope path below
    // would silently drop them. Handle before that bail (and before the
    // ratchet-warm await: presence must not wait on storage).
    if (outer.type === "peer_online" || outer.type === "peer_offline") {
      if (!hasListenerAuthority()) return;
      const pid = outer.peer;
      if (typeof pid !== "string" || pid.length === 0) return;
      if (outer.type === "peer_online") {
        _peerPresenceOnline.add(pid);
        // Pre-attach a KNOWN owner that just came online: the reconnecting
        // app's session_sync flows through the fresh channel, and frames we
        // broadcast in the handshake gap are routed instead of dropped.
        if (!ext.activePeers.has(pid)) {
          void (async () => {
            const known = await _findKnownPeer(pid);
            if (!known || !hasListenerAuthority()) return;
            // Review #2 (PR #37): a peer_offline may have landed while this
            // lookup was pending — re-check the live presence view so we
            // never attach a peer the relay just declared gone (that would
            // recreate the dead destination until the next transition).
            if (!_peerPresenceOnline.has(pid)) return;
            if (!ext.activePeers.has(pid)) _attachOwner(relay, pid, known.name);
          })();
        }
      } else {
        _peerPresenceOnline.delete(pid);
        // Owner socket gone — drop the channel so broadcasts stop signing +
        // unicasting to a dest the relay will only drop ("dest not found").
        // Re-attach happens on the next inbound frame (auto-listener) or on
        // the matching peer_online above.
        // Review #3 (PR #37): route through _onPeerDisconnect instead of a
        // raw detach — losing the LAST owner must also clear currentTurnId
        // and run the no-owner cleanup, or a stale turn id makes later
        // follow-ups look busy (_isBusyForQueueDrain) with no turn-end to
        // drain them.
        _onPeerDisconnect(pid);
      }
      return;
    }

    if (!outer.peer || !outer.ct) return;

    // PR #25 review #2 — block every unsigned-frame decision until the
    // persisted ratchet has loaded; right after restart this closes the
    // window where a forged unsigned frame would pass `requiresSignature`.
    await _awaitRatchetWarm();
    if (!hasListenerAuthority()) return;
    // Already-attached owners: their PlainPeerChannel handles routing.
    if (ext.activePeers.has(outer.peer)) return;

    // Decode inner envelope (base64 JSON)
    let inner: ClientMessage;
    let decodeError: "not-json" | "no-type" | null = null;
    try {
      const plaintext = Buffer.from(outer.ct, "base64").toString("utf8");
      const parsed = JSON.parse(plaintext) as unknown;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof (parsed as Record<string, unknown>).type !== "string"
      ) {
        decodeError = "no-type";
      } else {
        inner = parsed as ClientMessage;
      }
    } catch {
      decodeError = "not-json";
    }
    if (decodeError) {
      const known = await _findKnownPeer(outer.peer);
      if (known && hasListenerAuthority()) {
        _traceAutoDrop(outer.peer, "undecodable", decodeError, outer.ct.length);
      }
      return;
    }

    const appPeerId = outer.peer;

    if (inner!.type === "pair_request") {
      // Security fix 2026-08 — a pair_request with a BAD signature is dropped
      // outright; a valid v2 one ratchets the peer to `signing` (below); a
      // v1/unsigned one is the legacy path (token still gates pairing).
      const verdict = _verifyInboundOuter(appPeerId, outer.ct, outer.sig, outer.sig2, outer.ts);
      if (!verdict.ok) {
        const known = await _findKnownPeer(appPeerId);
        if (known && hasListenerAuthority()) {
          _traceAutoDrop(appPeerId, verdict.reason, verdict.detail, outer.ct.length);
        }
        return;
      }
      await _handlePairRequest(
        relay,
        appPeerId,
        inner!,
        hasListenerAuthority,
        verdict.version === 2,
      );
      return;
    }

    // Reconnect path: known peer (peers.json) without an active channel
    // sends a non-pair message → attach + route through the new channel.
    // See pairing.md §Reconexão.
    const known = await _findKnownPeer(appPeerId);
    if (!hasListenerAuthority()) return;
    if (known) {
      // Security fix 2026-08 — same gate as the live channel applies (invalid
      // sig drops; unsigned drops once the peer has ratcheted).
      const verdict = _verifyInboundOuter(appPeerId, outer.ct, outer.sig, outer.sig2, outer.ts);
      if (!verdict.ok) {
        _traceAutoDrop(appPeerId, verdict.reason, verdict.detail, outer.ct.length);
        return;
      }
      const channel = _attachOwner(relay, appPeerId, known.name);
      // PR #25 review #3 — route the triggering ct through the channel's
      // normal pipeline (parse → POLICY dedup → dispatch) instead of
      // bypassing _deliver: a reconnect-time replay of a captured frame hits
      // the same seen-id LRU and is dropped.
      channel.deliverVerified(outer.ct);
      return;
    }

    // Unknown peer with non-pair_request inner — signal so the app can react
    // (peer was revoked / never paired). pair_request from unknown peer was
    // already handled above as a legitimate path. We never log inner contents,
    // only inner.type.
    const errReply: ServerMessage = {
      type: "error",
      code: "unknown_peer",
      message: "Peer not paired — re-scan QR",
    };
    const errCt = Buffer.from(JSON.stringify(errReply)).toString("base64");
    relay.send(JSON.stringify(_signedOuterBody(appPeerId, errCt)));
  };

  relay.on("message", onMsg);
  return () => relay.off("message", onMsg);
}

/**
 * Plan/27 Wave A: the pi-extension package version, so the
 * `pair_ok.harness.version` field reflects what's actually shipped. Read
 * from disk next to this module, best-effort (see `readPackageVersion`).
 * Cached at module load.
 */
function _readExtensionVersion(): string {
  return readPackageVersion(import.meta.url);
}
const _HARNESS = {
  name: "Pi coding agent",
  version: _readExtensionVersion(),
} as const;
const _HOSTNAME = hostname();

async function _handlePairRequest(
  relay: RelayClient,
  appPeerId: string,
  inner: Extract<ClientMessage, { type: "pair_request" }>,
  hasListenerAuthority: () => boolean,
  pairSignedV2?: boolean,
): Promise<void> {
  const sendInner = (msg: ServerMessage) => {
    const ct = Buffer.from(JSON.stringify(msg)).toString("base64");
    relay.send(JSON.stringify(_signedOuterBody(appPeerId, ct)));
  };

  const sendError = (code: PairErrorCode, message: string) => {
    sendInner({ type: "pair_error", in_reply_to: inner.id, code, message });
  };

  const status = qrSession.consumeToken(inner.token);
  if (status !== "ok") {
    const code: PairErrorCode =
      status === "expired"  ? "token_expired"
      : status === "consumed" ? "token_consumed"
      : "token_unknown";
    const msg =
      code === "token_expired"  ? "Ephemeral token expired. Generate a new QR with /remote-pi pair."
      : code === "token_consumed" ? "Token already consumed by another pair_request."
      : "Token was not issued by this Pi.";
    sendError(code, msg);
    return;
  }

  // A delayed signed revoke must lose authority before the same-process
  // re-pair enters storage; the replacement owns a fresh token snapshot.
  const producer = ext.selfRevoke;
  const producerEpoch = ext.selfRevokeEpoch;
  producer?.invalidateStorageAuthority();
  const pairedAt = new Date().toISOString();
  try {
    await addPeer({
      name: inner.device_name,
      remote_epk: appPeerId,
      paired_at: pairedAt,
      // Security fix 2026-08 — the pair frame arrived with a VALID v2
      // signature (dest-bound, fresh — verified by the auto-listener) → this
      // peer speaks the new scheme; enforce signatures from now on.
      ...(pairSignedV2 ? { signing: true } : {}),
    });
    if (!hasListenerAuthority()) return;
    _refreshPairingsCache();
    if (producer && ext.selfRevoke === producer && ext.selfRevokeEpoch === producerEpoch) {
      void producer.requestFreshCheck().catch(() => {
        // The regular cadence retries; pairing itself already succeeded.
      });
    }
  } catch (err) {
    if (!hasListenerAuthority()) return;
    sendError("internal_error", `Failed to persist peer: ${String(err)}`);
    return;
  }

  const cwd = ext.lastCtx && "cwd" in ext.lastCtx
    ? (ext.lastCtx as ExtensionCommandContext).cwd
    : process.cwd();
  // Prefer the user-configured agent_name (with broker suffix when on the
  // mesh) over the legacy parent/folder path — matches what the user sees
  // in the terminal title and in /remote-pi status.
  const sessionName = _displayName(cwd);

  _attachOwner(relay, appPeerId, inner.device_name);

  sendInner({
    type: "pair_ok",
    in_reply_to: inner.id,
    session_name: sessionName,
    session_started_at: ext.sessionStartedAt ?? Date.now(),
    // App uses this to address subsequent inner messages to the right room
    // when this Pi runs alongside others with the same epk. Defensive fallback
    // to roomIdFor(cwd, name) covers the edge case where pair_request lands
    // before _cmdStart could set ext.myRoomId (shouldn't happen in practice) —
    // and stays plan/41-consistent (same (cwd, name) derivation as the announce).
    room_id: ext.myRoomId ?? roomIdFor(cwd, sessionName),
    // Plan/27 Wave A — surface the host coding-agent identity + machine
    // hostname so the app can render a meaningful device row (and tell
    // two PCs apart even when nicknames collide).
    harness: _HARNESS,
    hostname: _HOSTNAME,
  });

  // Notify local RPC clients (e.g. Cockpit) that pairing completed, so they can
  // close the QR screen and show the new device. Pure data event (display:false)
  // — still emitted to the RPC stdout via the session stream.
  ext.pi?.sendMessage({
    customType: "remote-pi:paired",
    content: `Paired with ${inner.device_name}`,
    details: { name: inner.device_name, peerId: appPeerId, pairedAt },
    display: false,
  }, { triggerTurn: false });
}

// ── Extension factory (default export) ───────────────────────────────────────

// Stores most recent command context so the auto-listener can use ui.notify.
// NOTE: this is a CAPTURED command ctx — the SDK marks it stale after a
// session replacement (newSession/fork/switch/reload). We re-capture it via
// `withSession` when WE drive a newSession (see the session_new dispatch).
// Freshest base ExtensionContext, re-captured on EVERY `session_start`
// (startup/new/fork/reload/resume). The session_start ctx is always bound to
// the CURRENT session, so compact + cancel (base-ctx methods) routed through
// here never hit a stale ctx — regardless of who triggered the replacement
// (an app Quick Action OR a `/new` typed in the Pi TUI). It carries only
// base-ctx methods (no newSession — that's command-ctx only), so command ops
// keep using `ext.lastCtx`.
const _noopCtx = { ui: { notify: () => undefined }, abort: () => undefined };

// ── Lazy runtime entry points (plan/143, issue #61) ─────────────────────────
//
// The thin entry (index.ts) registers every command and event hook with cheap
// wrappers and dynamic-imports THIS module at use sites, so this whole graph
// (ws, qrcode-terminal, @noble/ed25519, ~45 internal modules) stays out of
// pi's startup path. The functions below are the handler bodies that used to
// live as closures inside the old factory, lifted verbatim (only the cheap
// gates — CTRL_PREFIX fast path, session_start auto-start gate, context
// filter — moved to the entry so they can answer synchronously).

/** Factory preamble (forwarded from the thin entry): pi-ask bridge rebind,
 *  agent-network skill deploy, global-pairings cache seed. Same relative
 *  order as the original factory (`ensureGlobalDirs()` runs inline in the
 *  entry — it only touches node:fs). */
export function factoryLazyInit(pi: ExtensionAPI): void {
  _recreateExtensionUiBridge(pi);
  try {
    _deployAgentNetworkSkill();
  } catch { /* best-effort init */ }
  _refreshPairingsCache();
}

/** `input` hook — remainder after the CTRL_PREFIX fast path that index.ts
 *  handles inline (the sync `action:"handled"` return must not wait on an
 *  import). Mirrors typed input to every connected owner. */
export function onInputRest(event: InputEvent): void {
  if (!_anyPeerActive()) return;
  if (event.source === "extension") return;
  const turnId = `local_${randomUUID()}`;
  ext.currentTurnId = turnId;
  // Plan/172 — Pi clock at acceptance (see _echoUserMessage).
  _broadcastToActive({ type: "user_input", id: turnId, text: event.text, ts: Date.now() });
}

/** `model_select` — cache the friendly model name and fan it out as
 *  room_meta so apps render the current model without a new pair.
 *  (Param is structural: the SDK's ModelSelectEvent isn't root-exported.) */
export function onModelSelect(event: { model?: unknown } | undefined | null): void {
  const m = event?.model as { name?: string; id?: string; provider?: string } | undefined;
  const modelName = m?.name ?? m?.id;
  if (!modelName) return;
  // Cache + fan out. Keeps the cached room_meta fresh so a future reconnect
  // carries the current model in its hello, and pushes a room_meta_update to
  // apps already subscribed. Plan/156: the provider id rides along when the
  // SDK exposes it (drives the plan-usage probe).
  _setCurrentModel(modelName, typeof m?.provider === "string" ? m.provider : undefined);
}

/** `thinking_level_select` — mirror the model_select room_meta path for the
 *  thinking level so apps hydrate the segmented control on first open.
 *  (Param is structural: the SDK's ThinkingLevelSelectEvent isn't root-exported.) */
export function onThinkingLevelSelect(event: { level?: unknown } | undefined | null): void {
  const level = event?.level as ThinkingLevel | undefined;
  if (!level) return;
  ext.currentThinking = level;
  if (ext.myRoomMeta) ext.myRoomMeta = { ...ext.myRoomMeta, thinking: level };
  if (!ext.relay || !ext.myRoomId) return;
  ext.relay.sendControl({
    type: "room_meta_update",
    room_id: ext.myRoomId,
    meta: { thinking: level },
  });
}

function _meshIdleContext(ctx: unknown): MeshDrainContext | undefined {
  return typeof (ctx as { isIdle?: unknown } | null | undefined)?.isIdle === "function"
    ? ctx as MeshDrainContext
    : undefined;
}

export function onAgentStart(pi: ExtensionAPI, ctx: ExtensionContext): void {
  ext.meshDelivery.for(pi).agentStart(_meshIdleContext(ctx));
  _ensureUiMirror(ctx);
  const runStartedAt = Date.now();
  ext.agentRunActive = true;
  ext.agentRunStartedAt = runStartedAt;
  ext.agentRunGeneration += 1;
  ext.turnText = ""; // a fresh run's replayable text starts empty
  ext.turnTextTurn = null; // (and belongs to no turn until the first delta)
  ext.assistantMsgTs = null; // plan/172 — no LLM reply is streaming yet
  // Plan/180 — publish busy transition to local broker (observability only).
  // Plan/182 — with the start of this run, so a sender's ACK can say for how long.
  ext.meshNode?.updateMeta({ busy: true, busy_since: runStartedAt });
  _notifyMeshUiListeners();
}

export function onMessageStart(event: MessageStartEvent): void {
  const message = event?.message as BufferMsg | undefined;
  if (!_anyPeerActive() || message?.role !== "user") return;
  _broadcastConsumedSteerForUserContent(message.content);
}

export function onMessageUpdate(event: MessageUpdateEvent): void {
  const ae = event?.assistantMessageEvent;
  if (ae?.type !== "text_delta") return;
  const delta = ae.delta as string;
  // Plan/172 — keep the reply-start time current even if the thin entry's
  // `message_start` saw no owner (it records it ungated; this is belt and
  // braces for a runtime loaded mid-message).
  const replyTs = _replyTsOf(event?.message);
  if (replyTs !== null) ext.assistantMsgTs = replyTs;
  if (ext.currentTurnId !== null && _anyPeerActive()) {
    _bufferAgentChunk(delta, ext.currentTurnId);
    return;
  }
  // Nobody to stream to (no seeded turn id — run started while all owners
  // were offline — or no attached peer, e.g. the last owner left
  // mid-turn). Accumulate the in-flight text so a mid-run attach can
  // replay it (see _maybeResumeTurnForOwner); broadcast nothing while
  // nobody listens.
  if (ext.agentRunActive) ext.turnText += delta;
}

/** Notify every connected owner that a tool is about to run (visibility
 *  only, NOT approval). tool_execution_start fires before the tool
 *  executes; tool_execution_end closes the loop with the result. Together
 *  they render a "Tool running… done" timeline in each paired app. */
export function onToolExecutionStart(event: ToolExecutionStartEvent): void {
  if (!_anyPeerActive()) return;
  // Flush any coalesced text first so the phone's timeline keeps
  // chronological order (it finalizes the streaming segment on arrival
  // of the tool_request).
  _flushAgentChunks();
  _broadcastToActive({
    type: "tool_request",
    tool_call_id: event.toolCallId,
    tool: event.toolName,
    args: enrichToolArgs(event.toolName, event.args),
    // Plan/172 — Pi clock at execution start, plus the reply that issued the
    // call (its SDK assistant-message timestamp) when one is streaming.
    ts: Date.now(),
    ...(ext.assistantMsgTs !== null ? { reply_ts: ext.assistantMsgTs } : {}),
  });
}

export function onToolExecutionEnd(event: ToolExecutionEndEvent): void {
  if (!_anyPeerActive()) return;
  // Stringify like the history mapper (same helper) so the live text == what
  // a session_sync replays for this tool. Raw `String(event.result)` turned
  // a content-array/object into "[object Object]" and the success branch sent
  // the object unstringified — both diverging from re-sync.
  const text = stringifyToolResult(event.result);
  // Plan/172 — Pi clock at execution end + the SDK's monotonic wall time of
  // `execute()` (absent when the tool did not run). Same fields a replayed
  // tool_result carries, so live == re-sync for the tool timing.
  const outcome = event.isError
    ? { error: text }
    : { result: text };
  const msg: ServerMessage = {
    type: "tool_result",
    tool_call_id: event.toolCallId,
    ts: Date.now(),
    ..._durationMsField((event as { durationMs?: unknown }).durationMs),
    ...outcome,
  };
  _broadcastToActive(msg);
}

/** Plan/172 — the SDK assistant-message timestamp as a finite number, else
 *  null. Structural read: the field is typed by the SDK, older builds may
 *  not carry it. */
function _replyTsOf(message: unknown): number | null {
  const ts = (message as { timestamp?: unknown } | null | undefined)?.timestamp;
  return typeof ts === "number" && Number.isFinite(ts) ? ts : null;
}

/** Plan/172 — `{ duration_ms }` for the wire when the SDK reported a usable
 *  (finite, non-negative) duration; `{}` otherwise, so the key never travels
 *  as null/NaN/undefined. Rounded: sub-millisecond precision is noise here. */
function _durationMsField(durationMs: unknown): { duration_ms?: number } {
  return typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
    ? { duration_ms: Math.round(durationMs) }
    : {};
}

/** Cumulative session buffer fed via `message_end`, which fires once per
 *  persisted message (user, assistant, toolResult) — same hook the SDK uses
 *  to persist to sessionManager (see agent-session.js:298-309). Pushing here
 *  accumulates the whole session over time, so session_sync can replay every
 *  turn — including turns initiated from the Pi terminal (source:"interactive")
 *  or RPC. Previous impl overwrote on `agent_end` and lost everything but the
 *  last turn (see diagnostics 14, 15). */
export function onMessageEnd(event: MessageEndEvent): void {
  const m = event?.message as { role?: string; content?: unknown; stopReason?: string; errorMessage?: string } | undefined;
  if (!m) return;
  if (m.role === "user" && _anyPeerActive()) {
    _broadcastConsumedSteerForUserContent(m.content);
  }
  if (m.role === "user") {
    // Plan/149 — count every persisted user message (terminal, app, RPC:
    // message_end fires once per row). No push — the counter rides the next
    // turn boundary.
    _bumpStatsUserMsgs();
    _maybeSuggestRefFromText(_contentText(m.content));
    // Plan/178 — before the row reaches the buffer, so history can name
    // the app message behind it.
    _linkOriginToRow(m);
  }
  if (m.role === "assistant") {
    // Plan/149 — scan assistant rows too: the agent pastes PR links far more
    // often than the user does.
    _maybeSuggestRefFromText(_contentText(m.content));
  }
  if (m.role === "user" || m.role === "assistant" || m.role === "toolResult") {
    ext.messageBuffer.push(m as unknown as BufferMsg);
  }
  // A failed provider turn is also room state: Home colors the session red
  // until a new turn starts. Unlike the chat error below, this is NOT gated
  // on attached owners — the room list must update while no chat is open.
  const providerFailed = m.role === "assistant" && m.stopReason === "error";
  if (providerFailed) _publishProviderError(true);
  // Forward the same failure to connected owners. Without this the app just
  // hangs with no response when the provider errors (e.g. the TUI's
  // "Provider finish_reason: error"): the SDK surfaces the failure as an
  // assistant message with stopReason "error" + an `errorMessage` (pi-ai).
  // `in_reply_to` ties it to the turn the app awaits.
  if (providerFailed && _anyPeerActive()) {
    // Drain coalesced text before the error so no turn tail is lost.
    _flushAgentChunks();
    const message = typeof m.errorMessage === "string" && m.errorMessage
      ? m.errorMessage
      : "Provider error";
    const errMsg: ServerMessage = ext.currentTurnId
      ? { type: "error", in_reply_to: ext.currentTurnId, code: "provider_error", message }
      : { type: "error", code: "provider_error", message };
    _broadcastToActive(errMsg);
  }
  // Fan out live context-window usage so the app shows it next to the working
  // indicator. Refreshed per message — frequent enough for multi-step turns.
  _refreshContextUsage();
}

export function onAgentEnd(pi: ExtensionAPI, ctx: ExtensionContext): void {
  ext.meshDelivery.for(pi).agentEnd(_meshIdleContext(ctx));
  // Plan/149 — turn boundary: bump the turn counter and push the counters
  // (the ONLY stats push point — never per message).
  ext.statsTurns += 1;
  _publishStats();
  // Plan/156 — turn boundary is the natural quota refresh point: usage
  // moved if anything did. Throttled + deduped inside.
  _voidMaybePublishPlanUsage();
  // Buffer is fed by `message_end`; here we only finalize the outbound
  // turn signal to every connected owner. No buffer mutation.
  // Flush coalesced text FIRST — the phone finalizes the streaming
  // segment on agent_done, so the tail must land before the done frame.
  _flushAgentChunks();
  // Plan/132 — run-completion marker rides the room_meta control path so
  // EVERY subscribed room (not just the app's active one — data frames are
  // demuxed by room app-side) can fire its local notification. Emitted
  // before the agent_done branch: it must not depend on a peer being
  // attached or the run having an app-seeded turn id.
  _publishRunDone(ext.currentTurnId ?? null);
  // Plan/134 defensive — abort paths are the risky ones for a lost
  // ui_prompt_end: if the SDK ever fails to pair one with its start, clear
  // the waiting flag here so it can't outlive the run. No-op when the
  // flag is already false (no extra broadcast).
  if (ext.myRoomMeta?.waiting_for_input === true) {
    _resetWaitingForInput();
  }
  // Reconciliation fallback (2026-08-22): snapshot the cumulative turn
  // text BEFORE clearing it, and ride it on agent_done. Receivers that
  // streamed the turn live compare against what they actually got and
  // heal a missing tail — closing the "final answer never renders" class
  // (lost/dropped tail frames) independent of relay ordering.
  const turnText = ext.turnText;
  ext.turnText = ""; // nothing left to replay for a later attach
  ext.turnTextTurn = null;
  if (_anyPeerActive() && ext.currentTurnId) {
    const done: Extract<ServerMessage, { type: "agent_done" }> = {
      type: "agent_done",
      in_reply_to: ext.currentTurnId,
    };
    if (turnText !== "") done.text = turnText;
    _broadcastToActive(done);
    ext.currentTurnId = null;
  }
  flushPendingReceivedImagePreviews();
  ext.lastConsumedSteerText = null;
  // What the ended run leaves behind. The drains below may start the NEXT
  // run and seed its id before its agent_start fires (that is what bumps the
  // generation), so the timer must not touch anything but this.
  const endedTurnId = ext.currentTurnId;
  // Plan/189 — one gate for everything the SDK may have refused earlier:
  // held messages first, then the two queues (same order as before).
  _retryRefusedHandOffs();

  // agent_end listeners finish before pi-agent-core clears its active run.
  // Defer mesh delivery to the next event-loop turn so triggerTurn cannot
  // collide with the prompt that emitted this event. A queued continuation
  // may start first; its generation keeps the older timer from clearing the
  // new run's busy flag.
  const endedGeneration = ext.agentRunGeneration;
  setTimeout(() => {
    if (ext.agentRunGeneration !== endedGeneration) return;
    ext.agentRunActive = false;
    ext.agentRunStartedAt = null;
    // Plan/180 — publish idle transition to local broker (observability only).
    ext.meshNode?.updateMeta({ busy: false });
    _notifyMeshUiListeners();
    // The run is over, so whatever id it had is dead, whatever it was called:
    // `resume_` (hydrated for a peer attaching mid-run), `local_` (typed in
    // the terminal), or an app message id. Until 2026-12-08 only `resume_`
    // ids were dropped here and the others only when an app was attached at
    // agent_end. A turn typed in the terminal and ended with the app closed
    // kept its id for good: the room looked busy forever, and a follow-up
    // sent later was parked for a turn end that had already happened.
    // Only what the ended run left behind: a follow-up or queued message
    // drained above may already have seeded the next run's id, and that
    // run's agent_start need not have fired when this timer runs.
    if (ext.currentTurnId !== endedTurnId) return;
    ext.currentTurnId = null;
    // Same truth for the working flag. turn_end normally clears it first; a
    // run that ends with no turn in between (aborted while compacting, which
    // announces working=true) would otherwise stay "working" until its next
    // turn, and the app offers follow-ups only for a room it believes works.
    if (ext.myRoomMeta?.working === true) {
      ext.myRoomMeta = { ...ext.myRoomMeta, working: false };
      if (ext.relay && ext.myRoomId) {
        ext.relay.sendControl({ type: "room_meta_update", room_id: ext.myRoomId, meta: { working: false } });
      }
    }
  }, 0);
}

// plan/34: the broker no longer gates delivery on busy state, so we no
// longer notify it of turn lifecycle. Working state is still published as
// room_meta over the relay (plan/32) below — that's independent of the
// broker and drives the app's working indicator.
export function onTurnStart(ctx: ExtensionContext): void {
  _ensureUiMirror(ctx);
  // Late model hydration, and correction. The model can be unknown at
  // connect (the SDK resolves it lazily), and what connect falls back to is
  // a GUESS: the configured default. A session that was resumed, or started
  // on another model (`--model`, PI_MODEL), runs that one instead, and the
  // SDK exposes it only once a turn starts. The live model is the truth at
  // that moment, so take it whenever it differs from what was announced, not
  // only when nothing was. Before, the gate was "nothing announced yet",
  // which the guess made false for the life of the room: the app showed the
  // configured default whatever the Pi ran.
  // Quiet by design in two cases: a one-shot override (plan/109) already
  // announced its model before the turn, and a picked model is the live one.
  try {
    const m = (ctx as Partial<ExtensionContext> & { getModel?: () => { name?: string; id?: string; provider?: string } | undefined }).getModel?.();
    const name = m?.name ?? m?.id;
    // The announced string may be the live model's display name or its id
    // (the registry is not always available at connect): either is "same".
    const sameModel =
      name === ext.currentModel ||
      (m?.id !== undefined && m?.id === ext.currentModel);
    if (name && !sameModel) {
      _setCurrentModel(name, typeof m?.provider === "string" ? m.provider : undefined);
    }
  } catch { /* defensive — never block a turn on a model lookup */ }
  // Plan/32 Part B: publish working=true as room_meta (raw, no debounce —
  // the debounce lives in the app). Same shape as the model/thinking updates.
  if (ext.myRoomMeta) ext.myRoomMeta = { ...ext.myRoomMeta, working: true };
  if (ext.relay && ext.myRoomId) {
    ext.relay.sendControl({ type: "room_meta_update", room_id: ext.myRoomId, meta: { working: true } });
  }
  // A new LLM request supersedes the previous failure. Publish working first:
  // provider red has visual priority, so the retry goes straight red → blue
  // instead of flashing idle green between the two full-state broadcasts.
  _publishProviderError(false);
  _refreshContextUsage();
}

export function onTurnEnd(): void {
  // Plan/32 Part B: publish working=false as room_meta (raw, no debounce).
  if (ext.myRoomMeta) ext.myRoomMeta = { ...ext.myRoomMeta, working: false };
  if (ext.relay && ext.myRoomId) {
    ext.relay.sendControl({ type: "room_meta_update", room_id: ext.myRoomId, meta: { working: false } });
  }
  _refreshContextUsage();
  // Plan/189 — through the SDK gate (see _retryRefusedHandOffs).
  _retryRefusedHandOffs();
  // Plan/109 — restore the live model after a one-shot override turn.
  void _revertModelOverride();
}

// Plan/134: pi 0.84.4 fires ui_prompt_start/end whenever Pi starts/stops
// waiting on a BLOCKING user-facing ctx.ui prompt — pi-ask's ask_user or
// any other extension's confirm/select/input/editor/custom. Publish the
// tri-state input; `working` stays untouched (independent flags — see
// _publishWaitingForUser). The runtime `typeof` guards keep the vitest
// mocks (which pass plain objects) safe without weakening the types.
export function onUiPromptStart(event: UIPromptStartEvent): void {
  const kind = typeof event?.kind === "string" ? event.kind : undefined;
  const title = typeof event?.title === "string" ? event.title : undefined;
  _setWaitingSdkInput(true, kind, title);
}

export function onUiPromptEnd(): void {
  // Plan/190 — a mirrored dialog still blocks the agent (a prompt nested in
  // another one, or a desktop editor left open after the phone answered).
  // The mirror releases the flag when its last prompt settles.
  if (ext.uiMirror?.hasPending()) return;
  _setWaitingSdkInput(false);
}

/** `session_before_compact` — the event.preparation filter mutation runs
 *  inline in the entry (it must complete synchronously); this is the
 *  working=true publication that brackets the compaction. */
export function onSessionBeforeCompact(): void {
  _publishWorking(true);
}

// Plan/32: compaction feedback. compact() doesn't run a turn, so bracket it
// with working=true/false here.
export function onSessionCompact(event: SessionCompactEvent): void {
  const entry = event?.compactionEntry as { summary?: unknown; tokensBefore?: unknown } | undefined;
  const summary = typeof entry?.summary === "string" ? entry.summary : "";
  const tokensBefore = typeof entry?.tokensBefore === "number" ? entry.tokensBefore : 0;
  const ts = Date.now();
  // (2) Persist in history: the CompactionEntry never reaches ext.messageBuffer
  // via message_end (only user/assistant/toolResult), so push a synthetic
  // marker the mapper turns into a `compaction` event — survives session_sync.
  ext.messageBuffer.push({ role: "compaction", content: summary, timestamp: ts, tokensBefore });
  // (1) Live result to every connected owner.
  _broadcastToActive({ type: "compaction", summary, tokens_before: tokensBefore, ts });
  // (3) Working ends.
  _publishWorking(false);
  // Plan/189 — the SDK is STILL compacting inside this handler (it emits the
  // event before it clears the compaction state), so the drains are refused
  // here and the retry poll delivers them a moment later instead of losing
  // them to an invisible rejection.
  _retryRefusedHandOffs();
}

/** Plan/189 — `session_before_compact` opened a `working` bracket. A manual
 *  compaction runs no turn, so when it fails nothing closed the bracket: the
 *  room stayed "working" for good, the app offered follow-ups to an idle Pi
 *  and parked them for a turn end that never came. Automatic compaction
 *  (`threshold`, `overflow`) runs after `agent_end`, so it leaves the same
 *  stuck bracket unless a run is still live. */
export function onSessionCompactFailed(event: { reason?: unknown }): void {
  // The SDK compacts automatically AFTER agent_end (it already emitted turn_end
  // and our timer cleared the run), so an auto failure on an idle Pi leaves the
  // same stuck bracket. Only a run that is still live may keep the flag: its
  // own turn_end closes it, and a retry turn raises it again at turn_start.
  if (event?.reason !== "manual" && ext.agentRunActive) return;
  _publishWorking(false);
  // The SDK cleared its compaction state before this event: retry now.
  _retryRefusedHandOffs();
}

/** `session_start` — heavy half. The cheap auto-start gate (daemon /
 *  print-mode / cwd / local-config check) runs inline in the entry, which
 *  passes `autoStart` and has ALREADY set ext.autoInited when it fired. */
export function onSessionStart(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  autoStart: boolean,
): void {
  // Plan/190 — a new ctx.ui exists from here on (new session or reload).
  _ensureUiMirror(ctx);
  // Plan/152 — capture the SDK identity on startup AND every replacement.
  // If the room is already connected, persist immediately: waiting for the
  // next relay reconnect would make Quit resume the pre-/new conversation.
  try {
    const sessionId = ctx.sessionManager.getSessionId().trim();
    ext.piSessionId = sessionId || null;
  } catch {
    ext.piSessionId = null;
  }
  if (ext.myRoomId) _registerRoomForKeeper(ctx.cwd, ext.myRoomId);
  // Every session gets its own delivery controller. This does NOT activate it:
  // only _cmdJoin chooses which session receives mesh envelopes.
  ext.meshDelivery.for(pi).captureContext(ctx);
  // Plan/134 — a session replacement/rebind kills any prompt that belonged
  // to the replaced session: clear a stale waiting_for_input so it can't
  // survive into the new session's hello/meta snapshot. Published (not just
  // reset) because the relay link is typically still up here.
  if (ext.myRoomMeta?.waiting_for_input === true) {
    _resetWaitingForInput();
  }
  // A replacement session must not inherit the previous session's API failure.
  if (ext.myRoomMeta?.provider_error === true) _publishProviderError(false);
  // session_shutdown disposes per-session pi-ask subscriptions. A host that
  // reuses this module instance does NOT re-run the factory, so rebind the
  // bridge here; fresh-module hosts already created theirs in the factory.
  // PR #59 review #2 — always via the shared helper so the rebind keeps
  // the waiting_for_input fallback hook (a bare createExtensionUiBridge here
  // silently dropped it, killing the fallback after the first session on
  // pis without ui_prompt events).
  if (!ext.extensionUiBridge) {
    _recreateExtensionUiBridge(pi);
  }
  // Rearm a reused-but-disposed instance. The session_shutdown teardown (below)
  // sets ext.disposed=true assuming the host re-evaluates THIS module fresh for
  // the replacement session, yielding a new instance with ext.disposed=false. Some hosts
  // instead REUSE the same module instance across ctx.newSession(). Rearm that
  // instance, but retain the shutdown generations as replacement authority:
  // `_cmdRoot` waits for any canceled outgoing root to drain, then starts exactly
  // one fresh lifecycle only if no later stop/shutdown superseded this session.
  // No-op when a fresh instance IS created and at first boot.
  if (ext.disposed) {
    ext.disposed = false;
    const restartAuthority: RootRestartAuthority = {
      rootLifecycleGeneration: ext.rootLifecycleGeneration,
    };
    // Match fresh boot: replacement must not open first-run setup in an
    // unconfigured cwd or auto-start a marked subagent child (#203). Unmarked
    // local-only configs still rejoin; their flag gates only the relay (#236).
    if (
      !isPiSubagentChildProcess()
      && localConfigExists("cwd" in ctx ? ctx.cwd : process.cwd())
    ) {
      void _cmdRoot(ctx, restartAuthority);
    }
  }
  // Auto-start remote-pi on a fresh boot when the entry's gate passed. Daemon
  // mode has no interactive UI → use the headless ctx; interactive sessions
  // use the real session_start ctx (has ui.notify + dialogs for the
  // first-run wizard). We init here — on session_start — NOT via a
  // factory-return setTimeout(0): the SDK only calls bindCore() right
  // before emitting session_start, so a setTimeout(0) from the factory
  // raced it and crashed with "Extension runtime not initialized" inside
  // _emitRelayState -> sendMessage (issue #44 has the print-mode sibling).
  if (autoStart) {
    const isDaemon = process.env["REMOTE_PI_DAEMON"] === "1";
    const initCtx = isDaemon
      ? ({ ui: _headlessUi(), cwd: process.cwd() } as Pick<ExtensionContext, "ui" | "cwd">)
      : ctx;
    void _cmdRoot(initCtx);
  }
}

/** `session_shutdown` — teardown of THIS instance's live handles when the
 *  SDK replaces the session (switch_session / new / fork / reload / quit).
 *  Awaited by the SDK (`teardownCurrent`) BEFORE the replacement runtime is
 *  created, guaranteeing the next instance starts from a clean slate. */
export async function onSessionShutdown(pi?: ExtensionAPI): Promise<void> {
  // Plan/182 — detach the queue presence publisher before disposing the FIFO
  // so shutdown does not emit a trailing `queue: 0` frame on a closing socket.
  ext.stopQueuePresence?.();
  ext.stopQueuePresence = null;
  // Invalidate this session's queued delivery before any teardown await. An
  // unrelated second session has a distinct controller and remains untouched.
  if (pi) ext.meshDelivery.dispose(pi);
  else ext.meshDelivery.disposeActive();
  // Revoke async authority synchronously, before any teardown await. `ext.disposed`
  // blocks the outgoing continuation immediately; the root and candidate
  // generations keep queued work stale even if a same-module session_start
  // clears `ext.disposed` before its promises settle.
  ext.disposed = true;
  // Plan/156 — the plan-usage refresh timer must not outlive the session
  // (same orphaned-timer rule as resetExtensionState).
  _stopPlanUsageTimer();
  // Plan/180 — stop headless/supervisor sync timers and observers cleanly.
  _stopHeadlessSyncTimers();
  ext.delegationFooterUnsub?.();
  ext.delegationFooterUnsub = null;
  ext.peersDetailed = [];
  ext.supervisorDaemons = [];
  ext.supervisorOnline = null;
  ext.pendingHeadlessSpawns.clear();
  ext.rootLifecycleGeneration += 1;
  ext.relayLifecycleGeneration += 1;
  ext.meshJoinGeneration += 1;
  // The bridge owns live pi.events subscriptions + flow TTLs. Dispose before
  // the outgoing session is replaced so stale listeners cannot leak or
  // double-broadcast. session_start rebinds it on module-reuse hosts; fresh
  // module instances create their bridge in the factory.
  ext.extensionUiBridge?.dispose();
  ext.extensionUiBridge = null;
  // Plan/190 — the hook dies with the session's ctx.ui; its prompts and
  // auto-cancel timers must not outlive it. Nothing is broadcast: the relay
  // is about to go idle.
  ext.uiMirror?.dispose();
  ext.uiMirror = null;
  // Drop captured ctxs immediately. On module-reuse hosts the same instance
  // survives session replacement; leaving `ext.lastCtx` pointing at the now-
  // stale command ctx is what crashed pi in _refreshFooter on peer reconnect
  // (issue #55). session_start re-binds `ext.lastEventCtx` for the new session.
  ext.lastCtx = null;
  ext.lastEventCtx = null;
  // No bye reason: the process keeps running and the fresh instance re-joins
  // the SAME relay room, so an explicit offline→online flap would be wrong.
  // Revoke producer/Relay/bridge authority while the global node is still
  // visible, before close() can begin its asynchronous UDS leave.
  if (ext.state !== "idle") {
    _goIdle();
  } else {
    ext.meshNode?.detachBridge();
  }

  const meshNode = ext.meshNode;
  ext.meshNode = null;
  ext.sessionName = null;
  ext.sessionPeerCount = 0;
  let meshClose: Promise<void> | null = null;
  try { meshClose = meshNode?.close() ?? null; } catch { /* best-effort */ }

  if (ext.cwdLock) {
    try { ext.cwdLock.release(); } catch { /* best-effort */ }
    ext.cwdLock = null;
    ext.lockedName = null;
  }
  try { await meshClose; } catch { /* best-effort */ }
}

/** `/remote-pi [sub]` — the main dispatcher (routing table unchanged from
 *  the original inline handler). Registered by the entry with a forwarding
 *  handler; the nested per-action commands forward here too. */
export async function dispatchRootCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
  const sub = args.trim();
  if      (sub === "")                       { await _cmdRoot(ctx); }
  else if (sub === "setup")                  { await _cmdSetup(ctx); }
  else if (sub === "status")                 { _cmdStatus(ctx); }
  else if (sub === "stop")                   { await _cmdStop(ctx); }
  else if (sub === "pair" || sub.startsWith("pair ")) { await _cmdPair(ctx, sub.slice("pair".length).trim()); }
  else if (sub === "devices")                { await _cmdList(ctx); }
  else if (sub.startsWith("revoke"))         { await _cmdRevoke(sub.slice("revoke".length).trim(), ctx); }
  // set-advertise first: `startsWith("set-")` would not disambiguate, but
  // more importantly "set-relay" is not a prefix of "set-advertise", so
  // order only matters if a future subcommand shares a prefix. Keep them
  // adjacent so that stays visible.
  else if (sub.startsWith("set-advertise"))  { _cmdSetAdvertise(sub.slice("set-advertise".length).trim(), ctx); }
  else if (sub.startsWith("set-relay"))      { _cmdSetRelay(sub.slice("set-relay".length).trim(), ctx); }
  else if (sub === "relay" || sub.startsWith("relay ")) { await _cmdRelay(sub.slice("relay".length).trim(), ctx); }
  else if (sub === "config")                 { _cmdConfig(ctx); }
  else if (sub === "rename" || sub.startsWith("rename ")) { await _renameAgent(sub.slice("rename".length).trim()); }
  else if (sub === "peers")                  { await _cmdPeers(ctx); }
  else if (sub === "mesh")                   { await _cmdMesh(ctx); }
  else if (sub === "interrupt" || sub.startsWith("interrupt ")) { _cmdInterrupt(sub.slice("interrupt".length).trim(), ctx); }
  else if (sub.startsWith("create"))         { await cmdCreate(sub.slice("create".length).trim(), ctx); }
  else if (sub.startsWith("remove"))         { await cmdRemove(sub.slice("remove".length).trim(), ctx); }
  else if (sub === "daemons")                { await cmdDaemonsList(ctx); }
  else if (sub === "doctor")                 { await cmdDoctor(ctx); }
  else if (sub === "daemon start" || sub.startsWith("daemon start "))     { await cmdDaemonStart(ctx, sub.slice("daemon start".length).trim() || undefined); }
  else if (sub === "daemon stop" || sub.startsWith("daemon stop "))       { await cmdDaemonStop(ctx, sub.slice("daemon stop".length).trim() || undefined); }
  else if (sub === "daemon restart" || sub.startsWith("daemon restart ")) { await cmdDaemonRestart(ctx, sub.slice("daemon restart".length).trim() || undefined); }
  else if (sub === "daemon status")          { await cmdDaemonStatus(ctx); }
  else if (sub.startsWith("daemon send"))    { await cmdDaemonSend(sub.slice("daemon send".length).trim(), ctx); }
  else if (sub === "cron" || sub.startsWith("cron ")) { await cmdCron(sub.slice("cron".length).trim(), ctx); }
  else if (sub === "install")                { cmdInstall(ctx, { linkCli: true }); }
  else if (sub === "uninstall")              { cmdUninstall(ctx, { linkCli: true }); }
  else                                       { await _cmdRoot(ctx); }
}

// ── Command implementations ───────────────────────────────────────────────────

/**
 * `/remote-pi status` — full state snapshot. Two lines: local mesh + relay.
 *
 * Always callable; safe when nothing is up (renders the off variants).
 * Reuses the same icons as the footer so terminal + status output stay
 * visually consistent.
 */
function _cmdStatus(ctx: Pick<ExtensionContext, "ui">): void {
  const relayUrl = ext.relayUrl ?? resolveRelayUrl().url;

  // Mesh line
  let meshLine: string;
  if (ext.meshNode) {
    const name = ext.meshNode.name();
    meshLine = `🟢 Local mesh: connected as "${name}" (${ext.sessionPeerCount} peer${ext.sessionPeerCount === 1 ? "" : "s"})`;
  } else {
    meshLine = "⚪ Local mesh: not connected";
  }

  // Relay line — paired state is derived from ext.activePeers.size now.
  let relayLine: string;
  if (ext.state === "idle") {
    relayLine = `⚪ Relay: off (${relayUrl}) — run /remote-pi to start`;
  } else if (ext.activePeers.size > 0) {
    const count = ext.activePeers.size;
    const shortids = [...ext.activePeers.keys()].map((peerId) => peerId.slice(0, 8)).join(", ");
    relayLine = `🟢 Relay: ${count} owner${count === 1 ? "" : "s"} online (${shortids}) (${relayUrl})`;
  } else {
    relayLine = ext.hasGlobalPairings
      ? `🟢 Relay: on, waiting for an app to connect (${relayUrl})`
      : `🟡 Relay: on, waiting for first pairing (${relayUrl})`;
  }

  // Advertise line — only when it differs from the relay URL, i.e. when the
  // phone dials a different address than this process does. That is the whole
  // point of the split, and the one case where "which URL is in effect?" has
  // two answers, so it is also the one case worth spelling out.
  const advertised = resolveAdvertisedRelayUrl((url) => toPhoneReachableUrl(url));
  const advertiseLine =
    advertised && advertised !== relayUrl
      ? `\n  📱 Pairing QR advertises: ${advertised}`
      : "";

  const headlessBadge = formatHeadlessStatus(_buildLiveMeshSnapshot().summary);
  const headlessLine = headlessBadge ? `\n  ${headlessBadge.text} (Alt+M / /remote-pi mesh)` : "";

  ctx.ui.notify(`[remote-pi]\n  ${meshLine}\n  ${relayLine}${advertiseLine}${headlessLine}`, "info");
}

/**
 * Plan/25 Wave D: `/remote-pi peers`.
 *
 * Queries the local broker for the aggregated peer inventory (`list_peers`
 * returns locals + cross-PC entries prefixed with `<pc_label>:`). Formats
 * the result grouped by source so users can see at a glance who's on
 * their machine vs. on a paired sibling Pi.
 */
async function _cmdPeers(ctx: Pick<ExtensionContext, "ui">): Promise<void> {
  if (!ext.meshNode) {
    ctx.ui.notify("[remote-pi] Not on the local mesh. Run /remote-pi to join.", "warning");
    return;
  }
  let peers: string[];
  try {
    const reply = await ext.meshNode.request("broker", { type: "list_peers" }, 2000);
    peers = (reply.body as { peers?: string[] } | null)?.peers ?? [];
  } catch (err) {
    ctx.ui.notify(`[remote-pi] peers list failed: ${String(err)}`, "error");
    return;
  }
  // Exclude self from the printed list — `list_peers` returns every peer
  // registered with the broker including the caller, which is noise here.
  const selfName = ext.meshNode.name();
  ctx.ui.notify(`[remote-pi] peers:\n${formatPeerInventory(peers, selfName)}`, "info");
}

/**
 * Plan/183 — `/remote-pi interrupt [on | off | status]`.
 * Toggles priority steering for incoming `$rp_interrupt` messages in the
 * running session and publishes the new `interrupt` presence immediately.
 */
function _cmdInterrupt(arg: string, ctx: Pick<ExtensionContext, "ui">): void {
  const verb = arg.trim().toLowerCase();
  if (verb === "" || verb === "status") {
    ctx.ui.notify(
      `[remote-pi] Priority interrupts: ${ext.interruptEnabled ? "on" : "off"}`,
      "info",
    );
    return;
  }
  if (verb === "on" || verb === "off") {
    const next = verb === "on";
    ext.interruptOverride = next;
    ext.interruptEnabled = next;
    ext.meshNode?.updateMeta({ interrupt: next });
    ctx.ui.notify(
      `[remote-pi] Priority interrupts: ${next ? "on" : "off"}${ext.meshNode ? " (published to mesh)" : ""}`,
      "info",
    );
    return;
  }
  ctx.ui.notify("[remote-pi] Usage: /remote-pi interrupt [on | off | status]", "warning");
}

async function _shutdownMeshNode(node: MeshNodeView): Promise<MeshDialogActionResult> {
  if (!node.canShutdown || node.isSelf || node.kind === "device" || node.kind === "mcp") {
    return { ok: false, message: `Cannot shut down "${node.name}" from this dialog.` };
  }
  if (node.shutdownAction === "supervisor_stop" && node.daemonId) {
    try {
      const data = await callSupervisor({ op: "stop", id: node.daemonId });
      return {
        ok: true,
        message: data.stopped
          ? `Stopped headless worker "${node.name}" (${node.daemonId}).`
          : `Worker "${node.name}" already ${data.state}.`,
      };
    } catch (err) {
      return {
        ok: false,
        message: `Supervisor stop failed for "${node.name}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  if (!node.address || !ext.meshNode) {
    return { ok: false, message: `Peer "${node.name}" is not reachable on the local mesh.` };
  }
  try {
    const replyEnv = await ext.meshNode.request(
      node.address,
      { $rp_control: { op: "session_shutdown" } },
      REMOTE_SHUTDOWN_TIMEOUT_MS,
    );
    const res = (replyEnv.body as RpControlResult | null)?.rp_control_result;
    if (!res) {
      return { ok: false, message: `"${node.name}" replied without a control result (out-of-date remote-pi).` };
    }
    if (!res.ok) {
      return { ok: false, message: `Shutdown refused by "${node.name}": ${res.error ?? "unknown error"}` };
    }
    return {
      ok: true,
      message: `Shutdown accepted by "${node.name}" (exits when current turn settles).`,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const hint = /timed out/i.test(detail)
      ? " (the peer may still be shutting down — press r to refresh)"
      : "";
    return {
      ok: false,
      message: `Shutdown request to "${node.name}" failed: ${detail}${hint}`,
    };
  }
}

/**
 * Plan/180 — `/remote-pi mesh` (and `Alt+M` shortcut). Opens the interactive
 * Mesh & Headless Inspector overlay in TUI mode, or prints a formatted text
 * snapshot via `ctx.ui.notify` outside TUI mode.
 */
async function _cmdMesh(ctx: ExtensionCommandContext): Promise<void> {
  _ensureDelegationFooterWiring();
  const cwd = "cwd" in ctx && typeof ctx.cwd === "string" ? ctx.cwd : process.cwd();
  const { openMeshInspectorDialog } = await import("./ui/mesh_dialog.js");
  await openMeshInspectorDialog(ctx, {
    getSnapshot: () => _buildLiveMeshSnapshot(cwd),
    refresh: async () => {
      const tasks: Promise<void>[] = [];
      if (ext.meshNode) tasks.push(_refreshSessionPeerCount(ext.meshNode, ctx, false));
      tasks.push(_refreshSupervisorSnapshot(ctx));
      await Promise.allSettled(tasks);
      return _buildLiveMeshSnapshot(cwd);
    },
    shutdownNode: (node) => _shutdownMeshNode(node),
    clearFinishedDelegations: () => ext.delegations.clearFinished(),
    subscribe: (listener) => {
      ext.uiStateListeners.add(listener);
      return () => { ext.uiStateListeners.delete(listener); };
    },
  });
}

/**
 * Root handler for `/remote-pi`. On first run (no local config) drops into
 * the wizard; on subsequent runs auto-joins the local mesh + starts the
 * relay (if opted in during setup), then prints the status.
 *
 * `/remote-pi` is intentionally the only command users need day-to-day:
 * idempotent connect + status display.
 */
async function _cmdRoot(
  ctx: Pick<ExtensionContext, "ui" | "cwd">,
  restartAuthority?: RootRestartAuthority,
): Promise<void> {
  const rootLifecycleGeneration = restartAuthority?.rootLifecycleGeneration
    ?? ext.rootLifecycleGeneration;

  if (ext.cmdRootInFlight) {
    try {
      await ext.cmdRootInFlight;
    } catch (err) {
      // Stale authority stops here. A current normal duplicate preserves the
      // outgoing error, while a current replacement suppresses that old-session
      // failure and falls through to start one fresh root below.
      if (!_isCurrentRootLifecycle(rootLifecycleGeneration)) return;
      if (!restartAuthority) throw err;
    }
    if (!_isCurrentRootLifecycle(rootLifecycleGeneration)) return;
    if (!restartAuthority) {
      _cmdStatus(ctx);
      return;
    }
  }

  if (!_isCurrentRootLifecycle(rootLifecycleGeneration)) return;

  const run = _cmdRootInner(ctx, rootLifecycleGeneration);
  ext.cmdRootInFlight = run;
  try {
    await run;
  } finally {
    if (ext.cmdRootInFlight === run) ext.cmdRootInFlight = null;
  }
}

async function _cmdRootInner(
  ctx: Pick<ExtensionContext, "ui" | "cwd">,
  rootLifecycleGeneration: number,
): Promise<void> {
  // A root retains its startup epoch through every pre-candidate await. This is
  // stronger than `ext.disposed`, which a same-module session_start intentionally
  // clears while an outgoing continuation may still be pending.
  if (!_isCurrentRootLifecycle(rootLifecycleGeneration)) return;

  const cwd = "cwd" in ctx ? (ctx as ExtensionCommandContext).cwd : process.cwd();
  // Lock identity is (cwd, name). Several agents may run in the SAME folder; the
  // requested name just has to be made unique. Derive the name the same way
  // `_cmdJoin` does so the lock and the mesh registration agree on identity.
  const requestedName = loadLocalConfig(cwd).agent_name || defaultAgentName(cwd);

  // Per-(cwd,name) lock. Interactive agents may coexist by auto-suffixing
  // (`name#2`, `name#3`, …), but supervised daemons must be singletons for their
  // registered cwd/name. If a daemon silently came up as `#2`, the supervisor
  // would report "running" while the mesh had duplicate peers for one repo.
  if (ext.cwdLock === null) {
    const isDaemon = process.env["REMOTE_PI_DAEMON"] === "1";
    const maxAttempts = isDaemon ? 1 : 1000;
    for (let n = 1; n <= maxAttempts; n++) {
      const candidate = n === 1 ? requestedName : `${requestedName}#${n}`;
      const result = await acquireCwdLock(cwd, candidate);
      if (!_isCurrentRootLifecycle(rootLifecycleGeneration)) {
        if (result.ok) {
          try { result.release(); } catch { /* best-effort stale lock cleanup */ }
        }
        return;
      }
      if (result.ok) { ext.cwdLock = result; ext.lockedName = candidate; break; }
    }
    if (ext.cwdLock === null) {
      if (!_isCurrentRootLifecycle(rootLifecycleGeneration)) return;
      ctx.ui.notify(
        process.env["REMOTE_PI_DAEMON"] === "1"
          ? `[remote-pi] Daemon not started: another live agent already owns "${requestedName}" in this folder. Stop the old Pi process, then restart the daemon.`
          : `[remote-pi] Could not start: too many agents named "${requestedName}" already running in this folder.`,
        "warning",
      );
      return;
    }
  }

  // First-time wizard: no local config in this cwd → run interactive setup.
  if (!localConfigExists(cwd)) {
    const ui = ctx.ui as unknown as WizardUI;
    if (typeof ui.select !== "function") {
      _cmdStatus(ctx);
      return;
    }
    const baseDefault = defaultAgentName(cwd);
    const newConfig = await runSetupWizard(ui, {
      agent_name: baseDefault,
      use_relay: true,
    });
    if (!_isCurrentRootLifecycle(rootLifecycleGeneration)) return;
    if (!newConfig) {
      ctx.ui.notify("[remote-pi] Setup cancelled.", "info");
      return;
    }
    saveLocalConfig(cwd, newConfig);
    ctx.ui.notify(
      `[remote-pi] Config saved to ${cwd}/.pi/remote-pi/config.json`,
      "info",
    );
    if (!_isCurrentRootLifecycle(rootLifecycleGeneration)) return;
    await _cmdJoin(ctx);
    if (!_isCurrentRootLifecycle(rootLifecycleGeneration) || !ext.meshNode) return;
    if (effectiveAutoStartRelay(newConfig)) await _cmdStart(ctx);
    if (!_isCurrentRootLifecycle(rootLifecycleGeneration) || !ext.meshNode) return;
    _cmdStatus(ctx);
    return;
  }

  // Returning user with config: ALWAYS join the local UDS mesh on connect; the
  // relay is the only thing gated by auto_start_relay. So auto_start_relay:false
  // now means "local mesh, no relay" (matching the first-time/wizard path and
  // the field's documented intent) — previously a false flag skipped the mesh
  // join entirely, leaving the agent (incl. daemons) fully idle.
  const config = loadLocalConfig(cwd);
  if (!_isCurrentRootLifecycle(rootLifecycleGeneration)) return;
  if (!ext.meshNode) await _cmdJoin(ctx);
  // `_cmdJoin` returns void on a canceled/failed join, so recheck both the
  // root lifecycle and publication before bringing the Relay up.
  if (!_isCurrentRootLifecycle(rootLifecycleGeneration) || !ext.meshNode) return;
  if (effectiveAutoStartRelay(config) && ext.state === "idle") await _cmdStart(ctx);
  if (!_isCurrentRootLifecycle(rootLifecycleGeneration) || !ext.meshNode) return;
  _cmdStatus(ctx);
}

/**
 * `/remote-pi setup` — re-run the wizard. Defaults pre-fill from the
 * existing config so it doubles as an "edit" flow.
 */
async function _cmdSetup(ctx: Pick<ExtensionContext, "ui" | "cwd">): Promise<void> {
  const cwd = "cwd" in ctx ? (ctx as ExtensionCommandContext).cwd : process.cwd();
  const ui = ctx.ui as unknown as WizardUI;
  if (typeof ui.select !== "function") {
    ctx.ui.notify("[remote-pi] Setup requires an interactive UI.", "warning");
    return;
  }
  const current = loadLocalConfig(cwd);
  const baseDefault = defaultAgentName(cwd);
  const newConfig = await runSetupWizard(ui, {
    agent_name: current.agent_name ?? baseDefault,
    use_relay: effectiveAutoStartRelay(current),
  });
  if (!newConfig) {
    ctx.ui.notify("[remote-pi] Setup cancelled.", "info");
    return;
  }
  saveLocalConfig(cwd, newConfig);
  ctx.ui.notify(
    "[remote-pi] Config updated. Run /remote-pi to apply now.",
    "info",
  );
}

async function _cmdStart(ctx: Pick<ExtensionContext, "ui" | "cwd">): Promise<void> {
  if (ext.state !== "idle") {
    ctx.ui.notify("[remote-pi] Already started.", "warning");
    return;
  }
  const lifecycleGeneration = ++ext.relayLifecycleGeneration;
  // A newer start attempt supersedes any initial-connect retry an older
  // lifecycle left pending (PR #57 review): without this, that stale timer's
  // `!== null` guard would suppress THIS attempt's retry scheduling if its
  // connect also fails — and the stale callback would then no-op on the
  // generation mismatch, leaving the relay offline indefinitely. The retry's
  // own re-entry never hits this (its callback nulls the timer before calling
  // `_cmdStart`), so the backoff counter survives across retry attempts and
  // only a genuinely new lifecycle restarts the ladder.
  if (ext.initialConnectRetryTimer !== null) {
    clearTimeout(ext.initialConnectRetryTimer);
    ext.initialConnectRetryTimer = null;
    ext.initialConnectRetryAttempt = 0;
  }
  const isCurrentCandidate = (): boolean => (
    !ext.disposed &&
    lifecycleGeneration === ext.relayLifecycleGeneration &&
    ext.state === "idle" &&
    ext.relay === null
  );

  let edKp: Awaited<ReturnType<typeof getOrCreateEd25519Keypair>>;
  try {
    edKp = await getOrCreateEd25519Keypair();
  } catch (err) {
    // Identity lookup is part of the candidate lifecycle. A later stop/off or
    // session replacement must silence its stale rejection before any UI or
    // error propagation touches the superseded context.
    if (!isCurrentCandidate()) return;
    if (err instanceof KeyringUnavailableError) {
      // The platform keyring (macOS Keychain / Windows Credential Manager) is
      // locked/denied and there's no file identity to fall back to. We refuse
      // to mint a new key (that's what silently broke pairing after idle), so
      // abort cleanly with an actionable message instead of crashing or
      // re-pairing. Unlocking the keychain and re-running fixes it.
      ctx.ui.notify(
        "[remote-pi] Could not read this machine's identity: the system " +
        "keychain is locked or access was denied. Unlock it (open the app / " +
        "log in) and run /remote-pi again. Your pairing is NOT lost. " +
        "(Set REMOTE_PI_ALLOW_FILE_IDENTITY=1 only for headless hosts.)",
        "error",
      );
      return;
    }
    if (err instanceof PairedIdentityMissingError) {
      // Issues #95/#69: this process can't reach the keyring that holds the
      // paired identity (classically a `systemd --user` daemon vs. the desktop
      // session that paired). Minting a fresh key here would make SelfRevoke
      // wipe peers.json seconds later and take the phone offline, so storage
      // refuses. Surface the actionable fix instead of failing silently.
      ctx.ui.notify(
        "[remote-pi] Could not read this machine's identity, but devices are " +
        "already paired — refusing to generate a new one (that would revoke " +
        "them). This process likely cannot reach the same keyring as the " +
        "session that paired (e.g. a systemd --user daemon). Give the service " +
        "keyring access, or copy the paired keypair to ~/.pi/remote/identity.json " +
        "(0600) so both contexts read the same identity.",
        "error",
      );
      return;
    }
    throw err;
  }
  // Re-check immediately after the first await, before cache/config/model/UI
  // mutation or Relay construction. `ext.disposed` alone is insufficient because
  // same-module session_start intentionally clears it for the replacement.
  if (!isCurrentCandidate()) return;
  ext.cachedEd25519 = edKp;

  const { url: relayUrl, source } = resolveRelayUrl();
  const myShort = Buffer.from(edKp.publicKey).toString("base64").slice(0, 8);

  const cwd = "cwd" in ctx ? (ctx as ExtensionCommandContext).cwd : process.cwd();
  // Same name we send in pair_ok — keeps room_meta.name and the per-pair
  // session_name aligned so the app shows consistent labels.
  const sessionName = _displayName(cwd);
  // plan/41: derive the App↔Pi room from (cwd, name) so several agents in the
  // SAME folder get distinct rooms (the app renders one tile per agent). The
  // default/unnamed case preserves the legacy cwd-only id (no re-keying). Uses
  // the SAME name as room_meta.name / pair_ok below — the invariant that the
  // app pairs on the room the Pi actually announces.
  //
  // Plan/120 — a config `room_id` override wins over the cwd-derived id. The
  // supervisor's device daemon sets this to DEVICE_ROOM so it connects in a
  // fixed room independent of its (temp/home) cwd, letting the phone route
  // offline terminal-open requests to it.
  const localCfg = loadLocalConfig(cwd);
  const roomId = localCfg.room_id ?? roomIdFor(cwd, sessionName);

  // Seed the current model from the SDK's resolved selection so room_meta
  // carries it on connect. `model_select` only fires on an explicit set/cycle
  // (NOT on settings load), so a headless daemon that just runs its default
  // model never emits it — without this its room_meta would omit the model and
  // the app shows "unknown". `getModel()` returns the session's resolved model
  // in every mode (interactive + RPC daemon); turn_start hydrates it later if
  // the SDK resolves the model lazily.
  if (!ext.currentModel) {
    try {
      const c = ctx as Partial<ExtensionContext> & {
        model?: { name?: string; id?: string; provider?: string };
        getModel?: () => { name?: string; id?: string; provider?: string } | undefined;
      };
      // Prefer the live getModel() / ctx.model — populated for an interactive
      // Pi. For a HEADLESS DAEMON both are undefined at connect: the SDK only
      // resolves `this.model` lazily at the first turn, and `model_select`
      // never fires for a default-model session. So fall back to the CONFIGURED
      // default (defaultProvider/defaultModel in <cwd>/.pi/settings.json) —
      // the model the daemon will use UNLESS the session was resumed or started
      // on another one. It is a guess: onTurnStart corrects it from the live
      // model at the first turn. Without this an idle daemon (never prompted →
      // no turn) would never report its model and the app shows "unknown".
      const live = c.getModel?.() ?? c.model;
      if (live) {
        ext.currentModel = live.name ?? live.id ?? undefined;
        // Plan/156 — remember the provider id (drives the plan-usage probe).
        if (typeof live.provider === "string" && live.provider) ext.currentProvider = live.provider;
      } else {
        // The model the supervisor started this Pi with is exact and known
        // before the first turn (`REMOTE_PI_START_MODEL`). Prefer it to the
        // configured default, which is only a guess; see session/start_model.ts.
        const startModel = readStartModel();
        const sm = SettingsManager.create(cwd);
        const provider = startModel?.provider ?? sm.getDefaultProvider();
        const modelId = startModel?.id ?? sm.getDefaultModel();
        // Plan/156 — even without a live model, the configured default
        // provider tells the probe what account to read.
        ext.currentProvider = provider ?? null;
        if (modelId) {
          ext.currentModel = modelId;
          // pi 0.83: resolve the friendly name via the live ctx registry when one
          // is available (upstream #112 — never touches the package's factory
          // surface; falls back to last-good, then an inert stub). Sync and
          // best-effort: the raw id above is already a safe immediate default.
          const found = provider
            ? ensureModelRegistry((c ?? ext.lastEventCtx ?? ext.lastCtx) as unknown as ActionCtx | null)
                .find(provider, modelId)
            : undefined;
          if (found?.name) ext.currentModel = found.name;
        }
      }
    } catch { /* defensive — never block start on a model lookup */ }
  }

  // Plan/28 Wave D.1: seed thinking from the SDK's current level so the
  // first room_meta hello already carries it. `pi.getThinkingLevel()` is
  // safe at this point — extension factory has been bound by the SDK
  // before any command handler fires. Future toggles go through the
  // `thinking_level_select` event handler above.
  try {
    ext.currentThinking = ext.pi?.getThinkingLevel() as ThinkingLevel | undefined;
  } catch { /* defensive — never block /remote-pi start on this */ }

  // Plan/149 — seed the session-slot state from the rooms registry: a
  // `pi --continue` in the same cwd is the same ROOM, so gh_ref and the
  // activity counters resume instead of restarting from zero.
  const seededGhRef = _seedSessionSlotFromRegistry(roomId);

  const roomMeta: { name: string; cwd: string; model?: string; provider?: string; thinking?: ThinkingLevel; git?: WireGitStatus | null; context_usage?: WireContextUsage | null; gh_ref?: WireGhRef | null; stats?: WireSessionStats | null; plan_usage?: PlanUsage | null } = { name: sessionName, cwd };
  const modelName = _currentModelName();
  if (modelName) roomMeta.model = modelName;
  // Plan/161 — the provider slug rides the hello so the app can group by
  // provider from the very first announce (before any model update fires).
  if (ext.currentProvider) roomMeta.provider = ext.currentProvider;
  if (ext.currentThinking) roomMeta.thinking = ext.currentThinking;
  // Plan/107b — seed the git snapshot into the hello so room_announced
  // already carries it (apps render the Home-list git line immediately).
  roomMeta.git = await getGitStatus(cwd);
  ext.lastGitStatus = roomMeta.git ?? null;
  // Seed context-window usage so the chat header shows it on connect.
  const helloUsage = ext.lastEventCtx?.getContextUsage?.();
  if (helloUsage) roomMeta.context_usage = helloUsage;
  // Plan/156 — seed the cached plan usage when it belongs to the CURRENT
  // provider (a switch to another provider must not leak the old account's
  // quota into the hello). The connect-ok hook below re-probes right after.
  if (ext.planUsageLastPayload && ext.planUsageLastPayload.provider === ext.currentProvider) {
    roomMeta.plan_usage = ext.planUsageLastPayload;
  }
  // Plan/149 — seeded ref + counters ride the hello (keeper rooms announce
  // the same fields from the registry on their side).
  if (seededGhRef) roomMeta.gh_ref = seededGhRef;
  if (ext.statsTurns > 0 || ext.statsUserMsgs > 0) {
    roomMeta.stats = { turns: ext.statsTurns, user_msgs: ext.statsUserMsgs };
  }
  // Persist so _attemptReconnect can replay the same hello payload — without
  // this, reconnect issues a bare hello and the relay creates a "default room"
  // entry that surfaces in the app as a phantom legacy session.
  ext.myRoomMeta = roomMeta;

  ctx.ui.notify(`[remote-pi] Connecting to relay ${relayUrl} (source: ${source}, room: ${roomId})…`, "info");

  // Transport opens WebSocket; convert the canonical http(s):// stored
  // form to ws(s):// at this boundary. The relayUrl variable keeps the
  // http(s):// form for logging + mesh client construction below.
  //
  // Plan/140 D — bounded ghost-room retry: RoomAlreadyOpen on a fresh start
  // historically meant "another live terminal", but the holder can also be
  // OUR OWN dead connection (relay not yet reaped) or the supervisor's
  // keeper. Claim the keeper first, then retry — the ghost clears with the
  // relay's silence reaper or TCP teardown. Only after the window do we
  // surface the deterministic-conflict error.
  const GHOST_ROOM_RETRIES = 12;
  // Call-time env read so tests can tighten the cadence (the default makes
  // the RoomAlreadyOpen tests time out at 5 s otherwise).
  const GHOST_ROOM_RETRY_MS = Number(process.env["REMOTE_PI_GHOST_RETRY_MS"] ?? "") || 10_000;
  const relay = new RelayClient(toWebSocketUrl(relayUrl), edKp);
  const tryConnect = async (client: RelayClient): Promise<void> => {
    try {
      await client.connect({ roomId, roomMeta });
      return;
    } catch (err) {
      try { client.close(); } catch { /* best-effort rejected candidate cleanup */ }
      if (!(err instanceof RoomAlreadyOpenError)) throw err;
      _relayLog(roomId, "connect-rejected", "room_already_open");
      if (await _claimRoomFromKeeper(roomId)) {
        _relayLog(roomId, "keeper-yielded");
      }
      for (let attempt = 1; attempt <= GHOST_ROOM_RETRIES; attempt++) {
        await new Promise<void>((r) => setTimeout(r, GHOST_ROOM_RETRY_MS));
        if (!isCurrentCandidate()) throw err;
        try {
          await client.connect({ roomId, roomMeta });
          _relayLog(roomId, "connect-ok-after-reject", `attempt=${attempt}`);
          return;
        } catch (retryErr) {
          try { client.close(); } catch { /* best-effort rejected candidate cleanup */ }
          if (!(retryErr instanceof RoomAlreadyOpenError)) throw retryErr;
          _relayLog(roomId, "connect-rejected-retry", `attempt=${attempt}/${GHOST_ROOM_RETRIES}`);
        }
      }
      throw err;
    }
  };
  try {
    _relayLog(roomId, "connect-attempt", relayUrl);
    await tryConnect(relay);
  } catch (err) {
    // A stop, shutdown/replacement, relay-off, or newer start may supersede a
    // candidate before its rejection arrives. Keep the outgoing context silent;
    // only the authoritative attempt may report an error.
    if (!isCurrentCandidate()) return;
    if (err instanceof RoomAlreadyOpenError) {
      ctx.ui.notify(
        "[remote-pi] Already running in this cwd. Stop the other terminal first.",
        "error",
      );
      return;
    }
    // Not RoomAlreadyOpenError (deterministic conflict, stays fatal above):
    // keep retrying in the background so a transient DNS/network/relay
    // outage at process start cannot strand a daemon offline until manual
    // restart (upstream #128).
    ctx.ui.notify(
      `[remote-pi] relay connect failed: ${String(err)} — retrying in the background`,
      "error",
    );
    _scheduleInitialConnectRetry(lifecycleGeneration, ctx);
    return;
  }

  // The candidate is local until this publication point. Session shutdown,
  // stop/relay-off, or a newer start may have invalidated it while connect()
  // was pending; never let that stale continuation resurrect the Relay.
  if (!isCurrentCandidate()) {
    try { relay.close(); } catch { /* best-effort stale candidate cleanup */ }
    return;
  }

  ext.relay = relay;
  ext.relayUrl = relayUrl;
  ext.peerShort = myShort;
  ext.myRoomId = roomId;
  ext.state = "started";
  // Plan/190 — now that a phone can answer, make sure the dialogs are hooked
  // (covers a session that started before its first /remote-pi).
  _ensureUiMirror(ctx);
  // Plan/140 — this room is live: refresh lastSeen so the keeper covers it
  // the moment this session goes away.
  _registerRoomForKeeper(process.cwd(), roomId);
  _relayLog(roomId, "connect-ok", relayUrl);
  // A successful start settles the initial-connect retry loop (upstream #128).
  if (ext.initialConnectRetryTimer !== null) {
    clearTimeout(ext.initialConnectRetryTimer);
    ext.initialConnectRetryTimer = null;
  }
  ext.initialConnectRetryAttempt = 0;
  // Set ext.sessionStartedAt ONLY on first /remote-pi start since process boot.
  // Subsequent start cycles (after stop) preserve the original epoch so the
  // app keeps treating it as the same session (and merges new events from
  // the terminal turns that happened during the idle window). Pi process
  // restart is the only thing that produces a fresh session_started_at.
  if (ext.sessionStartedAt === null) ext.sessionStartedAt = Date.now();
  // ext.messageBuffer intentionally preserved across stop/start — it accumulates
  // message_end events for the lifetime of the Pi process, including turns
  // initiated from the terminal while the relay was disconnected.

  relay.on("close", () => _onRelayClose(relay));

  ext.stopAutoListener = _installAutoListener(relay);
  _subscribeOwnerPresence(relay); // 2026-08-21 — learn owner online/offline
  startGitRefresh(); // Plan/107b — begin room_meta.git polling
  // Plan/156 — the room is up: probe the provider subscription right away
  // (force past the 5-min throttle so a fresh connect always refreshes).
  _voidMaybePublishPlanUsage({ force: true });
  _refreshFooter(ctx);

  // SelfRevoke is the Pi path's single initial topology producer. Its first
  // coalesced sweep always publishes verified membership or a safe fallback
  // before the bridge may attach.
  let createdProducer = false;
  if (ext.selfRevoke === null) {
    createdProducer = true;
    const producerEpoch = ++ext.selfRevokeEpoch;
    ext.selfRevokeTopologyReadyEpoch = -1;
    ext.selfRevokeTopology = null;
    let producer!: SelfRevoke;
    producer = new SelfRevoke({
      client: new MeshClient(relayUrl),
      storage: { snapshotOwnerPubkeys, conditionalRemovePeer },
      myPubkey: edKp.publicKey,
      onRevoke: (rawOwnerPubkey, canonicalOwnerPubkey) => {
        if (
          ext.selfRevoke !== producer ||
          producerEpoch !== ext.selfRevokeEpoch
        ) {
          return;
        }
        _revokeActiveOwnerRuntime(canonicalOwnerPubkey);
        void rawOwnerPubkey; // exact storage removal already happened upstream
      },
      onAuthoritativeOwners: (canonicalOwnerPubkeys) => {
        if (
          ext.selfRevoke !== producer ||
          producerEpoch !== ext.selfRevokeEpoch
        ) {
          return;
        }
        const presentOwners = new Set(canonicalOwnerPubkeys);
        let effectFailed = false;
        for (const canonicalOwnerPubkey of [...ext.activePeers.keys()]) {
          if (
            ext.selfRevoke !== producer ||
            producerEpoch !== ext.selfRevokeEpoch
          ) {
            return;
          }
          if (presentOwners.has(canonicalOwnerPubkey)) continue;
          try {
            _revokeActiveOwnerRuntime(canonicalOwnerPubkey);
          } catch {
            effectFailed = true;
          }
        }
        if (effectFailed) throw new Error("Owner runtime reconciliation failed");
      },
      onTopologyChanged: (snapshot) => {
        if (
          ext.selfRevoke !== producer ||
          producerEpoch !== ext.selfRevokeEpoch
        ) {
          return;
        }
        ext.selfRevokeTopology = snapshot;
        ext.meshNode?.setTopology(snapshot);
        ext.selfRevokeTopologyReadyEpoch = producerEpoch;
        _attachBridgeIfReady();
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    ext.selfRevoke = producer;
    producer.start();
    await producer.checkOnce();
    if (
      ext.disposed ||
      ext.selfRevoke !== producer ||
      producerEpoch !== ext.selfRevokeEpoch ||
      ext.relay !== relay
    ) {
      return;
    }
  }

  // Relay reconnect reuses the current producer's retained snapshot. Initial
  // startup is callback-driven above, so it must not issue a second attach.
  if (!createdProducer) _attachBridgeIfReady();

  _emitRelayState();  // → connected
  ctx.ui.notify(`[remote-pi] state: started (peer=${myShort}) — Connected to relay ${relayUrl}`, "info");
}

/**
 * `/remote-pi pair` — always generates a fresh QR when the relay is up.
 *
 * Pre-W2D this rejected with "Already paired with X" once one owner was
 * connected, forcing /remote-pi stop to pair a second device — the
 * catch-22 the multi-channel refactor was designed to break. Now the new
 * device is **added** to `ext.activePeers` after scanning, while existing
 * owners keep their session.
 */
async function _cmdPair(ctx: Pick<ExtensionContext, "ui" | "cwd">, args = ""): Promise<void> {
  const cwd = "cwd" in ctx ? (ctx as ExtensionCommandContext).cwd : "";

  // Auto-bootstrap when services are down. Before this, `/remote-pi pair`
  // on a fresh terminal forced the user to call `/remote-pi` first — every
  // session began with the same surprise warning + second command. Now we
  // do the join + relay-start inline so the common "I just opened a
  // terminal and want to pair my phone" flow is a single command.
  //
  // We don't run the first-time wizard here: pair is a focused operation
  // and the wizard prompts are wrong UX in that flow. If there's no local
  // config, the user truly needs to run `/remote-pi` first to configure.
  if (ext.state === "idle") {
    if (!localConfigExists(cwd)) {
      ctx.ui.notify(
        "[remote-pi] First-time setup needed. Run /remote-pi to configure, then /remote-pi pair.",
        "warning",
      );
      return;
    }
    ctx.ui.notify("[remote-pi] Starting mesh + relay before pairing…", "info");
    if (!ext.meshNode) await _cmdJoin(ctx);
    if (ext.state === "idle") await _cmdStart(ctx);
  }

  // Relay must be up — the QR carries a token the app exchanges through
  // the relay. Without a live WS there's nothing for the scan to land on.
  if (ext.state === "idle" || !ext.relay) {
    ctx.ui.notify(
      "[remote-pi] Pair requires the relay to be connected. " +
      "Run /remote-pi to start it (or fix your relay URL via /remote-pi set-relay).",
      "warning",
    );
    return;
  }

  const edKp = ext.cachedEd25519!;
  // Embed the user-configured name in the QR so the app shows it on the
  // pairing screen before pair_ok lands (better UX than "remote" or a
  // raw path snippet).
  const sessionName = _displayName(cwd);

  // Optional `--ttl <seconds>` — RPC clients (e.g. Cockpit) pass a caller-
  // defined expiry. Defaults to TOKEN_TTL_MS, clamped to the safe window.
  const ttlMatch = /--ttl\s+(\d+)/.exec(args);
  const ttlMs = ttlMatch ? clampPairTtlMs(Number(ttlMatch[1]) * 1000) : TOKEN_TTL_MS;
  const { token, expiresAt } = qrSession.issueToken(ttlMs);
  const roomId = ext.myRoomId ?? roomIdFor(cwd, sessionName);
  // plan/102 — advertise the relay in the QR so the phone can adopt it. By
  // default that is the relay URL with loopback rewritten to this machine's
  // LAN address, since the phone cannot dial loopback. `REMOTE_PI_ADVERTISE` /
  // `set-advertise` override it, which is how an overlay address (Tailscale)
  // gets into the QR without moving this process off loopback. A null means
  // there is no honest address to advertise: emit the QR without `r` and let
  // the app fall back to its own relay setting.
  const advertisedRelay =
    resolveAdvertisedRelayUrl((url) => toPhoneReachableUrl(url)) ?? undefined;
  const qrUri = buildQRUri(token, edKp.publicKey, sessionName, roomId, advertisedRelay);
  // Render both the QR ASCII and the copy-paste URI inside the Pi TUI's
  // chat panel via `pi.sendMessage` — the same channel the SDK uses for
  // agent responses + tool results. `process.stderr.write` (the old QR
  // path via `displayQR`) broke the TUI layout because it bypassed the
  // chat widget and bled into the prompt area. qrcode-terminal v0.12
  // small mode is pure Unicode (█ ▀ ▄ space, no ANSI escapes — see
  // `lib/main.js:48-53`), so embedding the ASCII inside a sendMessage
  // content string renders correctly without raw escape bytes.
  if (ext.pi) {
    const qrAscii = renderQRAscii(qrUri);
    ext.pi.sendMessage({
      customType: "remote-pi:pair-code",
      content:
        `📱 Scan to pair:\n\n${qrAscii}\n` +
        `📋 Or copy this pairing code (camera-less devices):\n\n${qrUri}`,
      // Structured payload for RPC clients (e.g. Cockpit): render their own QR
      // from `uri` + show the expiry, without scraping the display string.
      details: { uri: qrUri, token, expiresAt, roomId, name: sessionName },
      display: true,
    });
  }

  ctx.ui.notify(
    `[remote-pi] QR ready — valid until ${new Date(expiresAt).toLocaleTimeString()}. ` +
    `Scan with the app, or copy the pairing code printed above.`,
    "info",
  );
  // Returns immediately; the auto-listener transitions to 'paired' on pair_request.
}

/**
 * `/remote-pi stop` — full teardown. Leaves the local UDS mesh AND closes
 * the relay. Safe when one or both are already off. To resume, run
 * `/remote-pi` again.
 */
async function _cmdStop(ctx: Pick<ExtensionContext, "ui">): Promise<void> {
  // Invalidate queued root work and local async candidates even when none has
  // published yet.
  ext.rootLifecycleGeneration += 1;
  ext.meshJoinGeneration += 1;
  ext.stopQueuePresence?.();
  ext.stopQueuePresence = null;
  ext.meshDelivery.disposeActive();
  const meshUp = ext.meshNode !== null;
  const relayUp = ext.state !== "idle";
  if (!meshUp && !relayUp) {
    ext.relayLifecycleGeneration += 1;
    ctx.ui.notify("[remote-pi] Already stopped — nothing to do.", "info");
    return;
  }

  // Preserve bye ordering, but revoke Relay/SelfRevoke/bridge authority while
  // the global node is still visible and before close() begins UDS leave.
  if (relayUp) {
    _goIdle("peer_stop");
  } else {
    ext.relayLifecycleGeneration += 1;
    ext.meshNode?.detachBridge();
  }

  const meshNode = ext.meshNode;
  ext.meshNode = null;
  ext.sessionName = null;
  ext.sessionPeerCount = 0;
  _stopHeadlessSyncTimers();
  ext.peersDetailed = [];
  ext.pendingHeadlessSpawns.clear();
  let meshClose: Promise<void> | null = null;
  try { meshClose = meshNode?.close() ?? null; } catch { /* best-effort */ }
  try { await meshClose; } catch { /* best-effort */ }

  ctx.ui.notify("[remote-pi] Stopped (mesh + relay disconnected).", "info");
  _refreshFooter(ctx);
}

async function _cmdList(ctx: Pick<ExtensionContext, "ui">): Promise<void> {
  const peers = await listPeers();
  if (peers.length === 0) { ctx.ui.notify("[remote-pi] No paired devices.", "info"); return; }
  // Multi-channel (W2D): each peer is either `online` (channel attached
  // right now) or `offline` (in peers.json but not connected). Replaces
  // the singleton " (active)" marker that only ever marked one peer.
  const lines = peers.flatMap((record) => {
    const inspected = _inspectPeerRecord(record);
    if (!inspected) return [];
    const tag = inspected.runtimeKey !== null && ext.activePeers.has(inspected.runtimeKey)
      ? " 🟢 online"
      : " ⚪ offline";
    return `• ${inspected.rawHandle.slice(0, 8)} — ${inspected.record.name}${tag}`;
  }).join("\n");
  ctx.ui.notify(`[remote-pi] Paired devices:\n${lines}`, "info");
}

async function _cmdRevoke(arg: string, ctx: Pick<ExtensionContext, "ui" | "cwd">): Promise<void> {
  const shortid = arg.trim();
  if (!shortid) {
    ctx.ui.notify(
      "[remote-pi] Usage: /remote-pi revoke <shortid>. Run /remote-pi list to see shortids.",
      "warning",
    );
    return;
  }

  // Revoke needs the relay so the revoked device gets a `bye` and its live
  // channel is torn down — not just a silent peers.json edit. Auto-bootstrap
  // the mesh + relay when down, mirroring `_cmdPair`.
  const cwd = "cwd" in ctx ? (ctx as ExtensionCommandContext).cwd : "";
  if (ext.state === "idle") {
    if (!localConfigExists(cwd)) {
      ctx.ui.notify(
        "[remote-pi] First-time setup needed. Run /remote-pi to configure, then /remote-pi revoke.",
        "warning",
      );
      return;
    }
    ctx.ui.notify("[remote-pi] Starting mesh + relay before revoking…", "info");
    if (!ext.meshNode) await _cmdJoin(ctx);
    if (ext.state === "idle") await _cmdStart(ctx);
  }
  if (ext.state === "idle" || !ext.relay) {
    ctx.ui.notify(
      "[remote-pi] Revoke requires the relay to be connected. " +
      "Run /remote-pi to start it (or fix your relay URL via /remote-pi set-relay).",
      "warning",
    );
    return;
  }

  const matches = (await listPeers())
    .map(_inspectPeerRecord)
    .filter((peer): peer is InspectedPeerRecord => peer !== null)
    .filter((peer) => peer.rawHandle.startsWith(shortid));

  if (matches.length === 0) {
    ctx.ui.notify(
      "[remote-pi] No peer matching that shortid. Run /remote-pi devices to see shortids.",
      "warning",
    );
    return;
  }

  if (matches.length > 1) {
    const collisions = matches.map((peer) => peer.rawHandle.slice(0, 8)).join(", ");
    ctx.ui.notify(
      `[remote-pi] Ambiguous shortid — ${matches.length} matches: ${collisions}. Use mais chars.`,
      "warning",
    );
    return;
  }

  const peer = matches[0]!;
  await removePeer(peer.rawHandle);
  _refreshPairingsCache();

  // Storage removal uses the exact saved representation; the active channel
  // is indexed by its canonical identity.
  if (peer.runtimeKey !== null) {
    clearAwaitingForPeer(peer.runtimeKey);
    if (ext.activePeers.has(peer.runtimeKey)) {
      const channel = ext.activePeers.get(peer.runtimeKey);
      try { channel?.send({ type: "bye", reason: "session_replaced" }); } catch { /* best-effort */ }
      _detachPeerChannel(peer.runtimeKey, { clearAwaiting: true });
      _refreshFooter();
    }
  }

  ctx.ui.notify(
    `[remote-pi] Revoked: ${peer.record.name} (${peer.rawHandle.slice(0, 8)}…)`,
    "info",
  );
}

export async function _shortidCompletions(
  prefix: string,
  valuePrefix = "",
): Promise<Array<{ value: string; label: string }>> {
  const peers = (await listPeers())
    .map(_inspectPeerRecord)
    .filter((peer): peer is InspectedPeerRecord => peer !== null);
  return peers
    .map((peer) => ({
      shortid: peer.rawHandle.slice(0, 8),
      name: peer.record.name,
    }))
    .filter((entry) => entry.shortid.startsWith(prefix))
    .map((entry) => ({
      value: `${valuePrefix}${entry.shortid}`,
      label: `${entry.shortid} (${entry.name})`,
    }));
}

function _cmdSetRelay(arg: string, ctx: Pick<ExtensionContext, "ui">): void {
  const raw = arg.trim();
  if (!raw) {
    ctx.ui.notify(
      "[remote-pi] Usage: /remote-pi set-relay <http:// or https:// url>",
      "warning",
    );
    return;
  }
  if (isWebSocketScheme(raw)) {
    ctx.ui.notify(
      `[remote-pi] Use http:// or https://. The extension converts to WebSocket automatically.`,
      "error",
    );
    return;
  }
  if (!isValidRelayUrl(raw)) {
    ctx.ui.notify(
      `[remote-pi] Invalid URL: ${raw}. Must start with http:// or https://`,
      "error",
    );
    return;
  }
  saveConfig({ relay: raw });
  ctx.ui.notify(
    `[remote-pi] Relay set to ${raw}. Run /remote-pi relay stop then /remote-pi relay start to apply.`,
    "info",
  );
}

/**
 * `/remote-pi set-advertise <url>` — the address the pairing QR carries.
 *
 * Separate from `set-relay` on purpose: this one changes what the *phone*
 * dials, leaving this process on whatever route it already uses. That is what
 * makes an overlay address (Tailscale, WireGuard) reachable from outside the
 * WLAN without taking the local loopback connection hostage to the VPN daemon.
 *
 * An empty argument clears it, restoring the plan/102 default of advertising
 * this machine's LAN address.
 */
function _cmdSetAdvertise(arg: string, ctx: Pick<ExtensionContext, "ui">): void {
  const raw = arg.trim();
  if (!raw) {
    saveConfig({ advertise: undefined });
    ctx.ui.notify(
      "[remote-pi] Advertised address cleared — the pairing QR falls back to " +
      "this machine's LAN address. To set one: /remote-pi set-advertise <url>",
      "info",
    );
    return;
  }
  if (isWebSocketScheme(raw)) {
    ctx.ui.notify(
      `[remote-pi] Use http:// or https://. The extension converts to WebSocket automatically.`,
      "error",
    );
    return;
  }
  if (!isValidRelayUrl(raw)) {
    ctx.ui.notify(
      `[remote-pi] Invalid URL: ${raw}. Must start with http:// or https://`,
      "error",
    );
    return;
  }
  saveConfig({ advertise: raw });
  ctx.ui.notify(
    `[remote-pi] Pairing QR will advertise ${raw}. Takes effect on the next ` +
    `/remote-pi pair — already-paired devices keep their current address.`,
    "info",
  );
}

/**
 * `/remote-pi config` — print the effective relay URL and where it came from
 * (upstream #119 family).
 *
 * Like the `relay` family it had no handler and fell through to the status
 * panel, which shows the URL but not the source — so `env` vs `config` vs
 * `default` was unverifiable without a restart.
 */
function _cmdConfig(ctx: Pick<ExtensionContext, "ui">): void {
  const { url, source } = resolveRelayUrl();
  const origin = source === "env"
    ? "REMOTE_PI_RELAY environment variable"
    : source === "config"
      ? "~/.pi/piper/config.json (set via /remote-pi set-relay)"
      : "built-in default";
  const live = ext.relayUrl && ext.relayUrl !== url
    ? `\n  ⚠ Live connection still on ${ext.relayUrl} — run /remote-pi relay stop then /remote-pi relay start to apply.`
    : "";
  ctx.ui.notify(`[remote-pi]\n  Relay URL: ${url}\n  Source: ${source} — ${origin}${live}`, "info");
}

/**
 * `/remote-pi relay [start|stop|status|url <url>]` — upstream issue #119.
 *
 * The README documents this family (`relay url` to point at a self-hosted
 * relay, `relay stop` + `relay start` to apply the change). Verbs map onto the
 * same primitives the RPC control channel already uses (`_handleControl`), so
 * the slash command and the Cockpit button can't drift: relay-only up
 * (`_cmdStart`) / relay-only down (`_goIdle`), never touching local-mesh
 * membership — that stays `/remote-pi stop`'s job.
 */
async function _cmdRelay(arg: string, ctx: ExtensionContext): Promise<void> {
  const raw = arg.trim();
  const [verb, ...rest] = raw.split(/\s+/);
  const value = rest.join(" ").trim();

  switch (verb) {
    case "":
    case "toggle":
      await _handleControl("relay:toggle");
      ctx.ui.notify(`[remote-pi] Relay ${_relayStatus()}.`, "info");
      _refreshFooter(ctx);
      return;
    case "start":
    case "on":
      if (_getState() === "idle") await _cmdStart(ctx);
      else ctx.ui.notify(`[remote-pi] Relay already ${_relayStatus()}.`, "info");
      _emitRelayState(true);
      return;
    case "stop":
    case "off":
      if (_getState() === "idle") {
        ctx.ui.notify("[remote-pi] Relay already disconnected.", "info");
      } else {
        _goIdle("peer_stop");
        ctx.ui.notify("[remote-pi] Relay disconnected (local mesh untouched).", "info");
      }
      _emitRelayState(true);
      _refreshFooter(ctx);
      return;
    case "status":
      _cmdStatus(ctx);
      _emitRelayState(true);
      return;
    case "url":
      // Same writer as `set-relay` — one code path, so validation and the
      // "restart to apply" hint can never diverge between the two spellings.
      _cmdSetRelay(value, ctx);
      return;
    default:
      ctx.ui.notify(
        "[remote-pi] Usage: /remote-pi relay [start|stop|status|url <http(s) url>]",
        "warning",
      );
      return;
  }
}

// ── Daemon registry commands (plan/26 Wave 1) ─────────────────────────────────

/**
 * `/remote-pi create [<cwd>] [--name <name>]`
 *
 * Promotes a folder to a daemon entry in `~/.pi/piper/daemons.json`. The
 * cwd is **always normalized to an absolute realpath** before storage —
 * `~/Movies`, `./Movies`, `../foo/Movies` all collapse to a single
 * canonical entry. Relative paths resolve against the Pi process's
 * current working directory, not the slash-command's `ctx.cwd`.
 *
 * Side effects on the cwd's local config (`<cwd>/.pi/remote-pi/config.json`):
 *   - If the config doesn't exist: created with `auto_start_relay=true`
 *     (mandatory for daemons) and `agent_name` from `--name` if provided.
 *   - If the config already exists: left untouched. Re-running `create`
 *     on an existing daemon is idempotent at this layer; the registry
 *     itself rejects duplicate cwds.
 */

function _resolveExtensionDir(): string {
  // dist/index.js → dist; skills sit at <extensionRoot>/skills/. When we run
  // from src/ via tsx (dev), index.ts is in src/ and skills/ is sibling. We
  // detect by checking both locations.
  const here = fileURLToPath(import.meta.url);
  // dist/index.js or src/index.ts → parent = <dist or src>; sibling = ../skills
  const parent = here.replace(/\/[^/]+$/, "");
  const candidateA = join(parent, "..", "skills"); // dist → ../skills
  const candidateB = join(parent, "skills");        // src → skills
  if (existsSync(candidateA)) return parent.replace(/\/dist$/, "");
  if (existsSync(candidateB)) return parent;
  return parent;
}

export function _deployAgentNetworkSkill(): void {
  // Pi SDK spec (core/skills.js): every skill must live at
  //   <skillsRoot>/<skill-name>/SKILL.md
  // The skill `name:` frontmatter must equal the parent directory name. We
  // ship the source pre-arranged that way so deploy is a straight copy into
  // ~/.pi/piper/skills/agent-network/SKILL.md.
  const root = _resolveExtensionDir();
  const src1 = join(root, "skills", "agent-network", "SKILL.md");
  const src2 = join(root, "..", "skills", "agent-network", "SKILL.md");
  const src = existsSync(src1) ? src1 : (existsSync(src2) ? src2 : null);
  if (!src) return;
  const dstDir = join(skillsDir(), "agent-network");
  const dst = join(dstDir, "SKILL.md");
  try {
    mkdirSync(dstDir, { recursive: true });
    copyFileSync(src, dst);
    // Cleanup legacy deploy at ~/.pi/piper/skills/agent-network.md (flat
    // layout, fails the Pi SDK's name-vs-parent-dir validation).
    const legacy = join(skillsDir(), "agent-network.md");
    if (existsSync(legacy)) {
      try { unlinkSync(legacy); } catch { /* ignored */ }
    }
  } catch { /* best-effort */ }
}

/**
 * Inject text into the agent as a user message, waking a turn. The Pi SDK's
 * `ExtensionAPI.sendUserMessage` is fire-and-forget (returns `void`) and
 * "always triggers a turn" — the SDK runtime owns any *async* turn failure
 * (no model/API key, expired auth, provider error), which surfaces in the
 * agent's own output, not back to us. Two gaps this helper closes, both of
 * which previously failed silently:
 *
 *   1. `ext.pi` not bound yet (activation race / mesh joined before the session
 *      attached): the old code did `if (!ext.pi) return`, dropping the message
 *      with no trace. We log it (the daemon forwards child stderr to its log
 *      with a cwd prefix, so it's visible in `journalctl`).
 *   2. A *synchronous* throw from `sendUserMessage` (e.g. malformed content):
 *      the old fire-and-forget call let it propagate out of the `onMessage`
 *      callback, which could wedge the read loop and blackout every later
 *      message. We catch + surface it instead.
 *
 * NOTE: this does NOT make a wake that fails *inside* the SDK observable —
 * that requires a fix in the Pi runtime (no extension-level error event
 * exists for it). See `.orchestration/results/mesh-liveness-stale-peer.md`.
 */
type SendUserMessageOptions =
  NonNullable<Parameters<ExtensionAPI["sendUserMessage"]>[1]>;

type WakeAgentResult =
  | { ok: true }
  | { ok: false; detail: string };

function _wakeAgent(
  content: Parameters<ExtensionAPI["sendUserMessage"]>[0],
  label: string,
  steeringBehavior?: SendUserMessageOptions["deliverAs"],
): WakeAgentResult {
  if (!ext.pi) {
    const detail = "agent session not bound yet";
    console.error(`[remote-pi] ${label}: ${detail} — message dropped`);
    return { ok: false, detail };
  }
  try {
    const options = steeringBehavior
      ? ({ deliverAs: steeringBehavior })
      : undefined;
    ext.pi.sendUserMessage(content, options);
    return { ok: true };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`[remote-pi] ${label}: agent rejected incoming message: ${detail}`);
    _safeNotify(`[remote-pi] failed to process incoming message: ${detail}`, "error");
    return { ok: false, detail };
  }
}

/**
 * Plan/109 — revert a one-shot model override after the turn ends. Restores
 * the live model to the original (captured before the switch) and unfreezes
 * the display so later model changes broadcast normally. No-op when no
 * override is pending (the common case — called on every turn_end).
 */
async function _revertModelOverride(): Promise<void> {
  if (ext.pendingModelRevert === null) return;
  const orig = ext.pendingModelRevert;
  ext.pendingModelRevert = null;
  if (!ext.pi) return;
  try {
    await ext.pi.setModel(orig);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`[remote-pi] model override revert failed: ${detail}`);
  }
}

/**
 * Plan/109 — send a user_message with a ONE-SHOT model override. Switches the
 * live session model to `msg.model`, freezes the displayed model (no flicker),
 * injects the message (starting a new turn), and remembers the original to
 * revert on turn_end. The on-disk default is never changed. Errors are
 * replied to the sender (model not in registry / no auth / agent rejected).
 */
async function _sendWithModelOverride(
  sender: PlainPeerChannel | null,
  msg: ClientUserMessage,
  echo = true,
  take?: MessageTake,
): Promise<void> {
  const override = msg.model;
  // Review F2 — a refusal here means nothing runs: the id must not swallow
  // a retry.
  const refuse = (error: ServerMessage): void => {
    ext.handledMessageIds.delete(msg.id);
    _replyError(sender, error);
  };
  if (!override || !ext.pi) return;
  const ctx = (ext.lastEventCtx ?? ext.lastCtx) as ActionCtx | null;
  let reg: ActionModelRegistry;
  try {
    // The caller invokes this fire-and-forget (`void _sendWithModelOverride`),
    // so an unawaited `ensureModelRegistry()` rejection would surface as an
    // unhandled rejection with no reply to the client. Catch it here instead.
    reg = ctx?.modelRegistry ?? (await ensureModelRegistry());
  } catch (err) {
    refuse({
      type: "error",
      code: "internal_error",
      in_reply_to: msg.id,
      message: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  // pi 0.83 made `refresh()` async; keep best-effort (a stale catalogue is
  // still usable) by swallowing its rejection rather than failing the send.
  try { await reg.refresh(); } catch { /* malformed models.json — best effort */ }
  const chosen = reg.find(override.provider, override.id);
  if (!chosen) {
    refuse({
      type: "error",
      code: "internal_error",
      in_reply_to: msg.id,
      message: `override model "${override.provider}/${override.id}" not in registry`,
    });
    return;
  }
  // Review F3 — a Stop inside the awaits above returned this message: the
  // model is not switched for it.
  if (take && !take.peek()) return;
  const orig = ctx?.getModel?.();
  let ok: boolean;
  try {
    ok = await ext.pi.setModel(chosen as FullSdkModel);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    refuse({ type: "error", code: "internal_error", in_reply_to: msg.id, message: `setModel failed: ${detail}` });
    return;
  }
  if (!ok) {
    refuse({ type: "error", code: "no_auth", in_reply_to: msg.id, message: `no auth configured for ${override.provider}/${override.id}` });
    return;
  }
  // Explicitly broadcast the temp model so the app header shows it for the
  // turn. Some pi versions don't emit `model_select` for a PROGRAMMATIC
  // setModel (the normal picker works because its setModel is a user action
  // that does fire the event), so call _setCurrentModel directly rather than
  // rely on the event. plan/109. (If model_select DOES fire, it's idempotent.)
  // Plan/161 — the override's provider rides along, so a cross-provider
  // one-shot override re-groups the tile AND tombstones plan_usage.
  _setCurrentModel(chosen.name, chosen.provider);
  // Remember the original to restore at turn_end (only the first override in
  // a turn sets the target — later overrides share the same revert).
  if (ext.pendingModelRevert === null && orig) ext.pendingModelRevert = orig as FullSdkModel;
  // Plan/189 — the SDK may have started compacting while the registry and the
  // model switch were awaited. The model stays switched (it reverts at the
  // turn's end); the message waits for the SDK like every other send.
  // Review F3 — a Stop inside the awaits above returned this message.
  if (take && !take()) return;
  if (!_sdkAcceptsPrompts()) {
    _holdUserMessage({ ...msg, model: undefined }, false, echo);
    return;
  }
  // Inject the message, starting a new turn (this path is only reached when
  // !shouldSteer — overrides during a running turn are ignored upstream).
  // Review F3 — taken here, in one step with the wake.
  if (take && !take()) return;
  const previousTurnId = ext.currentTurnId;
  ext.currentTurnId = msg.id;
  const wake = _wakeAgent(
    contentFromUserMessage(msg),
    `app user_message id=${msg.id} (override ${override.provider}/${override.id})`,
    "steer",
  );
  if (!wake.ok) {
    ext.currentTurnId = previousTurnId;
    await _revertModelOverride();
    refuse({ type: "error", code: "internal_error", in_reply_to: msg.id, message: `Agent rejected incoming message: ${wake.detail}` });
    return;
  }
  if (echo) _echoUserMessage(msg, false);
}

/**
 * Deliver an inbound agent-network (mesh) message to the agent + the app.
 *
 * Display: the app renders it in the TOOL timeline (a matched
 * tool_request/tool_result "agent-network" pair) — NOT as the user's own
 * message, which is what `sendUserMessage` used to produce (the reported bug).
 *
 * Wake: we inject a CUSTOM message (role:"custom"), not a user message. The
 * SDK's `convertToLlm` maps custom → a user-role LLM message, so the agent
 * still sees + replies to it, but `message_end` does NOT buffer role:"custom",
 * so it never replays as `user_input` on session_sync. Each joining session
 * owns its queue. Busy messages wait through `agent_end` until that session's
 * live context is idle, then append as one FIFO batch before a separate wake.
 * A wake request is confirmed only by `agent_start`, never assumed (#204/#216).
 * `id` lets the LLM echo it via
 * `agent_send(..., re=<id>)`.
 */
function _deliverMeshMessageToAgent(
  env: MeshEnvelope,
  joinedOwner?: MeshDeliveryController | null,
): void {
  // Plan/182 — a `seen` receipt answers one of our sends: the recipient's
  // agent read it early with `mesh_inbox({ action: "take" })`. It is not a content reply.
  // Record it and stop, before delegation tracking (plan/180) and delivery:
  // a receipt never starts a turn and never settles a delegation.
  const seenId = seenReceiptId(env.body);
  if (seenId !== null) {
    ext.seenReceipts.record(seenId, env.from, Date.now());
    return;
  }
  // Plan/183 — a `steered` receipt answers one of our urgent sends: a busy
  // recipient injected it into its running turn. Same rules as `seen`: record
  // and stop before delegation tracking and delivery.
  const steeredId = steeredReceiptId(env.body);
  if (steeredId !== null) {
    ext.seenReceipts.recordSteered(steeredId, env.from, Date.now());
    return;
  }
  // Plan/180 — correlate replies (`env.re`) with tracked outgoing delegations.
  ext.delegations.recordReply(env);
  const bodyText = typeof env.body === "string" ? env.body : JSON.stringify(env.body);
  const toolCallId = `mesh_${env.id}`;
  // Plan/172 — both halves are stamped on the Pi clock like a real tool pair
  // (the request is the delivery moment; no `duration_ms`: nothing executed).
  _broadcastToActive({
    type: "tool_request",
    tool_call_id: toolCallId,
    tool: "agent-network",
    args: env.re
      ? { from: env.from, re: env.re, message: bodyText }
      : { from: env.from, message: bodyText },
    ts: Date.now(),
  });
  _broadcastToActive({ type: "tool_result", tool_call_id: toolCallId, result: { from: env.from, message: bodyText }, ts: Date.now() });

  const owner = joinedOwner ?? ext.meshDelivery.active() ?? (ext.pi ? ext.meshDelivery.for(ext.pi) : null);
  if (!owner) {
    console.error(`[remote-pi] agent-network message from "${env.from}": agent session not bound yet — message dropped`);
    return;
  }
  // Plan/183 — priority interrupt: steer into a busy run when enabled and
  // within the per-run limit; idle sessions, interrupts-off, and excess
  // interrupts fall through to the ordinary FIFO.
  if (ext.interruptEnabled && isInterruptBody(env.body) && owner.canSteer()) {
    if (owner.steer(env)) {
      _safeNotify(`[remote-pi] Priority message from "${env.from}"`, "info");
      const senderPeer = ext.meshNode;
      if (senderPeer) {
        void senderPeer.send(env.from, steeredReceiptBody(env.id), null).catch((err) => {
          const detail = err instanceof Error ? err.message : String(err);
          console.error(`[remote-pi] steered receipt for "${env.id}" could not be sent: ${detail}`);
        });
      }
    }
    return;
  }
  if (!owner.deliver(env)) {
    console.error(`[remote-pi] agent-network message from "${env.from}": agent session is shutting down — message dropped`);
  }
}

/** Test-only entry point for verifying mesh-to-agent delivery semantics. */
export function _deliverMeshMessageToAgentForTest(env: MeshEnvelope): void {
  _deliverMeshMessageToAgent(env);
}

/** Test-only entry point for the stop/dispose half of owner activation. */
export function _disposeActiveMeshDeliveryOwnerForTest(): void {
  ext.meshDelivery.disposeActive();
}

/** Test-only: activate the same per-pi owner that _cmdJoin would capture. */
export function _activateMeshDeliveryOwnerForTest(pi: ExtensionAPI, ctx?: MeshDrainContext): void {
  _activateJoinedMeshDeliveryOwner(pi, ctx);
}

/**
 * Bind the joining session's live context immediately. A stop disposes that
 * context, and a fresh join must not wait for another lifecycle event.
 * Busy state comes from THIS session's isIdle(), never the process-wide
 * agentRunActive flag: another Pi may be the one running.
 */
function _activateJoinedMeshDeliveryOwner(
  ownerPi: ExtensionAPI | null,
  idleContext?: MeshDrainContext,
): MeshDeliveryController | null {
  if (!ownerPi) return null;
  const owner = ext.meshDelivery.activate(ownerPi);
  if (!idleContext) return owner;
  owner.captureContext(idleContext);
  try {
    if (!idleContext.isIdle()) owner.agentStart(idleContext);
  } catch {
    // A stale context clears itself on the next drain; do not invent busy
    // state that another session would have to clear.
  }
  return owner;
}

/**
 * Joins the fixed local UDS mesh ("local" session — see LOCAL_SESSION_NAME).
 * Called by `_cmdRoot` on first run and on subsequent runs when the relay
 * is up and the user hasn't explicitly stopped. The session name is no
 * longer user-configurable: every Pi on the same machine joins the same
 * broker.
 */
async function _cmdJoin(ctx: Pick<ExtensionContext, "ui" | "cwd">): Promise<void> {
  const cwd = "cwd" in ctx ? (ctx as ExtensionCommandContext).cwd : process.cwd();
  const local = loadLocalConfig(cwd);
  const sessionName = LOCAL_SESSION_NAME;
  // What the user configured for this agent…
  const requestedName = local.agent_name || defaultAgentName(cwd);
  // …and what we actually register: the name the cwd-lock reserved, which is
  // `requestedName` or a `#N` variant when same-named agents share this folder.
  // Falls back to requestedName when join runs without a prior `_cmdRoot` lock
  // (e.g. legacy/test paths).
  const agentName = ext.lockedName ?? requestedName;

  if (ext.meshNode) {
    ctx.ui.notify("[remote-pi] Already on the local mesh.", "warning");
    return;
  }
  // Capture the joining session NOW. A later factory call may replace ext.pi,
  // but it must never redirect this MeshNode's envelopes or busy state (#216).
  const ownerPi = ext.pi;
  const joinedOwner = _activateJoinedMeshDeliveryOwner(ownerPi, _meshIdleContext(ctx));
  const joinGeneration = ++ext.meshJoinGeneration;

  ensureGlobalDirs();
  mkdirSync(join(skillsDir(), "..", "sessions", sessionName), { recursive: true });

  const sock = sessionSockPath(sessionName);
  const audit = sessionAuditPath(sessionName);
  // Forward the cwd so the broker keys this peer by (cwd, name): a same-folder
  // same-name reincarnation (switch_session re-eval, app restart) takes over the
  // name instead of registering behind a mute `name#N` ghost. Canonicalize via
  // realpath so symlinked cwds map to one identity (matches roomIdForCwd).
  let canonCwd = cwd;
  try { canonCwd = realpathSync(cwd); } catch { /* cwd missing — use raw path */ }
  if (ext.interruptOverride === null) {
    ext.interruptEnabled = interruptDefaultEnabled();
  }
  const peer = new MeshNode({
    sockPath: sock,
    name: agentName,
    cwd: canonCwd,
    auditPath: audit,
    takeoverExisting: process.env["REMOTE_PI_DAEMON"] === "1",
    kind: _resolveSelfPeerKind(local),
    busy: ext.agentRunActive,
    // Plan/182 — presence the first ACK after joining already reports.
    ...(ext.agentRunActive && ext.agentRunStartedAt !== null ? { busy_since: ext.agentRunStartedAt } : {}),
    queue: joinedOwner?.depth() ?? 0,
    interrupt: ext.interruptEnabled,
    ...(typeof _currentPeerModelLabel() === "string" ? { model: _currentPeerModelLabel() } : {}),
  });
  _ensureDelegationFooterWiring();

  peer.onMessage((env) => {
    const body = env.body as Record<string, unknown> | null;
    // Broker system events: re-query broker for authoritative count + detailed
    // roster. Incremental ±1 drifts when peer_left is missed (leader leaves
    // cleanly, failover, etc.) — querying list_peers makes it self-healing.
    if (body && (body["type"] === "peer_joined" || body["type"] === "peer_left")) {
      if (body["type"] === "peer_left") {
        const leftAddress = typeof body["address"] === "string"
          ? body["address"]
          : (typeof body["name"] === "string" ? body["name"] : null);
        if (leftAddress) ext.delegations.markPeerLeft(leftAddress);
      }
      void _refreshSessionPeerCount(peer, ctx, true);
      _scheduleSupervisorRefresh(ctx);
      return;
    }
    if (body && body["type"] === "peer_updated") {
      _applyPeerUpdatedEvent(body, ctx);
      return;
    }
    if (env.from === "broker") return;  // other broker control messages — ignore

    // Plan/161 — session-control envelopes: intercepted and executed here,
    // BEFORE the conversational fall-through, so a control request never
    // enters this agent's LLM context. The reply rides a normal envelope
    // with re=<env.id>, which a sender's peer.request() correlates. Failures
    // inside the handler are contained (it replies with ok:false itself).
    const ctrlBody = env.body as RpControlRequest | null;
    const ctrl = ctrlBody?.$rp_control;
    if (ctrl && typeof ctrl === "object" && typeof ctrl.op === "string") {
      // Fire-and-forget backstop (ai-review #107 r8, wording): the handler
      // owns error replies — its internal try/catch answers any throw while
      // `replied` is still false. This outer catch therefore only fires when
      // that internal reply() itself failed to send, in which case logging
      // is the only honest option: a second envelope through the same
      // broken pipe cannot rescue the first, and must never duplicate a
      // successfully sent one.
      void _handleControlEnvelope(peer, env, ctrl, canonCwd).catch((e) => {
        console.error("[remote-pi] control envelope handler failed:", e);
      });
      return;
    }

    // Real agent-to-agent message (SessionPeer already correlated replies via
    // env.re before this point). Show it in the app's TOOL timeline and wake
    // the agent as a CUSTOM message — never as the user's own message.
    _deliverMeshMessageToAgent(env, joinedOwner);
  });

  // After failover (leader died, we re-elected): the new broker's peers map
  // starts fresh, but our cached `ext.sessionPeerCount` is stale. Re-seed it so
  // surviving peers don't carry the pre-failover count forever.
  //
  // The cross-PC bridge re-attach on failover (drop the stale broker ref,
  // re-wire against the fresh `localBroker()` if we were promoted to leader)
  // is handled INSIDE MeshNode — no manual teardown/ensure needed here.
  peer.onReconnect(() => {
    _refreshSessionPeerCount(peer, ctx);
  });

  const isCurrentCandidate = (): boolean => (
    !ext.disposed &&
    joinGeneration === ext.meshJoinGeneration &&
    ext.meshNode === null
  );

  let stopQueuePresence: (() => void) | null = null;
  try {
    const assigned = await peer.connect();
    // The candidate stays local until connect resolves. Shutdown, stop, or a
    // newer join invalidates its generation; close it instead of publishing a
    // ghost peer or allowing _cmdRoot to continue into Relay startup.
    if (!isCurrentCandidate()) {
      try { await peer.close(); } catch { /* best-effort */ }
      return;
    }
    ext.meshNode = peer;
    // Plan/182 — subscribe depth updates only once connected (so nothing mutates
    // peerMeta behind `_preAckListener` without writing on the wire) and re-sync
    // any turn-state or queue change that landed while `peer.connect()` was pending.
    const queuePublisher = throttleLatest((depth: number) => peer.updateMeta({ queue: depth }));
    const unsubscribeQueue = joinedOwner?.onDepthChange(queuePublisher.push);
    const stopOwnQueuePresence = (): void => {
      unsubscribeQueue?.();
      queuePublisher.dispose();
    };
    stopQueuePresence = stopOwnQueuePresence;
    ext.stopQueuePresence?.();
    ext.stopQueuePresence = stopOwnQueuePresence;
    peer.updateMeta({
      busy: ext.agentRunActive,
      ...(ext.agentRunActive && ext.agentRunStartedAt !== null ? { busy_since: ext.agentRunStartedAt } : {}),
      queue: joinedOwner?.depth() ?? 0,
      interrupt: ext.interruptEnabled,
    });
    ext.sessionName = sessionName;
    ext.sessionPeerCount = 1;  // optimistic — overwritten by list_peers below
    // Broker broadcasts `peer_joined` only to existing peers when a new one
    // arrives — the newcomer doesn't get retroactive joined events. Ask the
    // broker for the live peer list to seed the count correctly on join.
    void _refreshSessionPeerCount(peer, ctx);
    void _refreshSupervisorSnapshot(ctx);
    // Tell RPC clients (e.g. Cockpit) the EFFECTIVE mesh name. The broker
    // appends a `#N` suffix only on a same-(cwd,name) collision, so the name we
    // requested and the one actually assigned can differ. Emit a pure-data event
    // (display:false) carrying both + a `changed` flag so the client can rename
    // the agent in its own UI to match what the mesh/relay will show. Fired on
    // every join (incl. failover re-elect, which can re-assign the name), so the
    // client always reflects the live name, not just the first one.
    //
    // plan/38 decision E: we deliberately DO NOT persist `assigned`. A `#N` is a
    // RUNTIME collision resolution; freezing it into `agent_name` fossilizes an
    // accident and causes cross-folder name ping-pong across restarts. The clean
    // name (wizard / explicit `agent_name`) already lives in config or re-derives
    // from `basename(cwd)`; the event above carries the live `#N` for the UI.
    ownerPi?.sendMessage({
      customType: "remote-pi:name-assigned",
      content: assigned === requestedName
        ? `Mesh name: ${assigned}`
        : `Mesh name reassigned: "${requestedName}" → "${assigned}" (collision)`,
      details: { requested: requestedName, assigned, changed: assigned !== requestedName },
      display: false,
    }, { triggerTurn: false });
    ctx.ui.notify(
      `[remote-pi] Joined local mesh as "${assigned}" (${peer.currentRole()})`,
      "info",
    );
    _refreshFooter(ctx);
    // Plan/25 Wave B/C: try to bring up cross-PC routing now that the
    // local broker exists. No-op if the relay isn't up yet (will fire
    // again from `_cmdStart`).
    _attachBridgeIfReady();
  } catch (err) {
    // Detach only this candidate's own queue subscription (if the try threw
    // after subscribing); a late pre-connect failure must not clear a newer
    // candidate's live `ext.stopQueuePresence`.
    if (stopQueuePresence) {
      stopQueuePresence();
      if (ext.stopQueuePresence === stopQueuePresence) ext.stopQueuePresence = null;
      stopQueuePresence = null;
    }
    // Close on every failure path, not just the superseded one. A failed leader
    // election leaves this MeshNode owning the broker socket, so skipping close
    // would keep an idle session brokering the machine's mesh while it reports
    // "join failed" to the user.
    try { await peer.close(); } catch { /* best-effort */ }
    // A replacement/stop/newer join can invalidate this candidate before its
    // failure arrives; never notify the outgoing session ctx in that case.
    if (!isCurrentCandidate()) return;
    if (ownerPi) ext.meshDelivery.dispose(ownerPi);
    ctx.ui.notify(`[remote-pi] join failed: ${String(err)}`, "error");
  }
}

// ── routeClientMessage ────────────────────────────────────────────────────────

/**
 * Per-channel router. Replaces the W2D-pre `routeClientMessage` which
 * implicitly used the `_peerChannel` singleton for replies. Each
 * PlainPeerChannel now carries its own `sender` and passes it here so
 * sender-specific responses (cancelled, pong, session_history) flow back
 * through the right wire instead of being broadcast.
 *
 * Broadcast messages (user_input mirror, agent_chunk, tool_*) still use
 * `_broadcastToActive` from the SDK event handlers; this router only
 * handles incoming app→pi requests.
 */
function _abortCurrentTurn(
  fallbackCtx?: Pick<ExtensionContext, "abort">,
): boolean {
  const candidates: Array<Pick<ExtensionContext, "abort"> | null | undefined> = [
    ext.lastEventCtx,
    ext.lastCtx,
    fallbackCtx,
  ];

  for (const candidate of candidates) {
    if (!candidate || candidate === _noopCtx) continue;
    if (typeof candidate.abort !== "function") continue;
    try {
      candidate.abort();
      return true;
    } catch (err) {
      // Only skip SDK stale-ctx throws and try the next candidate. Real abort
      // failures rethrow so the cancel handler can report action_error.
      const msg = err instanceof Error ? err.message : String(err);
      if (/stale|session replacement or reload/i.test(msg)) continue;
      throw err;
    }
  }

  return false;
}

/**
 * Resolve the model registry for an action: prefer the LIVE session registry
 * from the extension ctx (reflects providers registered dynamically by other
 * extensions via `pi.registerProvider(...)`); otherwise fall back to the
 * async disk-backed registry. pi 0.83 made the fallback build async
 * (`ModelRuntime.create()`), so this awaits.
 */
async function _resolveRegistry(ctx: ActionCtx | null): Promise<ActionModelRegistry> {
  return ctx?.modelRegistry ?? (await ensureModelRegistry());
}

/** Union of the plan/28 typed-action ClientMessage variants that
 *  `_dispatchSessionAction` executes: the four mesh-controllable ops
 *  (`SessionActionMessage` — the SAME type the wire protocol exports) plus
 *  the two app-only ops (shutdown, thinking). Derived, not duplicated, so
 *  the wire subset and the dispatch set have one source. The plan/161 mesh
 *  control path synthesizes members of `SessionActionMessage` with a fresh
 *  `id` from the control envelope. */
type SessionActionMsg =
  | SessionActionMessage
  | Extract<ClientMessage, { type: "session_shutdown" | "thinking_set" }>;

/**
 * Plan/28 Wave B + plan/161 — the ONE dispatch for typed session actions.
 *
 * Extracted verbatim from the `_routeClientMessageFrom` switch so the app
 * path (PlainPeerChannel sender) and the agent mesh control path (plan/161
 * `$rp_control` envelope with a synthetic envelope-reply sender) execute
 * identical code with identical side effects (`_resetSessionForNew` fan-out
 * to attached app clients, `_goIdle`, daemon fresh-session recovery). Each case delegates to the
 * pure handler in `actions/handlers.ts`; this layer only unifies the dep
 * injection (sender, ext.pi, ext.lastEventCtx/ext.lastCtx, registry).
 * `ext.lastCtx` may be null or a narrower Pick than the handlers want, so
 * we cast to `ActionCtx` — fields that aren't present at runtime surface as
 * `action_error` by the handlers, not as a TypeError.
 *
 * `sender` is the handlers' `ActionReplySender` (structural `.send`), NOT
 * the router's `PlainPeerChannel`, so the mesh control path can pass a
 * reply sink that converts `action_ok`/`action_error`/`models_list` into a
 * normal reply envelope (`re` = request id).
 */
export function _dispatchSessionAction(
  sender: ActionReplySender,
  msg: SessionActionMsg,
  opts?: { forAgentTool?: boolean },
): void {
  // Same guard the router enforced ahead of the switch for these actions —
  // kept here so the mesh control path gets identical no-Pi semantics.
  if (!ext.pi) return;
  switch (msg.type) {
    case "session_compact":
      // Route through ext.lastEventCtx (refreshed on every session_start), NOT the
      // capturable-stale ext.lastCtx — compact must never hit a ctx left stale by
      // a prior New session. compact() is a base-ctx method, so the
      // session_start ctx suffices. Fall back to ext.lastCtx defensively if no
      // session_start has landed yet (keeps the pre-replacement happy path).
      handleSessionCompact((ext.lastEventCtx ?? ext.lastCtx) as ActionCtx | null, sender, msg);
      break;
    case "session_new": {
      const actionCtx = ext.lastCtx as ActionCtx | null;
      const daemonMode = process.env["REMOTE_PI_DAEMON"] === "1";
      // Fresh Pi session via the supervisor: ack, clear remote-pi's mirror, then
      // exit with the private code so the supervisor relaunches without
      // --continue → a genuinely fresh session. Used when there's NO command ctx
      // AND as recovery when the captured ext.lastCtx has gone STALE after an
      // external session replacement (compact, a /new typed in the TUI,
      // reload/resume). Reusing a stale ctx throws "stale after session
      // replacement", which previously surfaced to the app as a hard failure
      // ("session_new failed") and left New Context wedged.
      const restartFresh = () => {
        sender.send({ type: "action_ok", in_reply_to: msg.id, action: "session_new" });
        _resetSessionForNew(msg.id);
        // 500ms (ai-review #107 r5): this action_ok may travel a network hop
        // (mesh control envelope remote-reset) — 100ms could abort the send
        // mid-flush and leave the remote caller timing out on a reset that
        // actually succeeded.
        // (ai-review #107 r9: `_resetSessionForNew` below is SYNCHRONOUS — the
        // timer cannot cut it mid-run; it only bounds the reply flush window.)
        setTimeout(() => process.exit(EXIT_DAEMON_FRESH_SESSION), 500);
      };
      if (!actionCtx?.newSession) {
        if (daemonMode) {
          restartFresh();
          break;
        }
        sender.send({
          type: "action_error",
          in_reply_to: msg.id,
          action: "session_new",
          error: "newSession unavailable (no command ctx yet)",
        });
        break;
      }
      // Fast path: drive newSession in-process on the (hopefully fresh) command
      // ctx, re-capturing the replacement ctx via withSession so later command
      // ops target the current session. If the ctx turns out stale, recover by
      // restarting fresh (daemon) instead of failing the action.
      // Capture the method past the guard above: TS drops the `!actionCtx?.newSession`
      // narrowing inside the async closure, so bind it to a local const first.
      const newSession = actionCtx.newSession;
      void (async () => {
        try {
          const result = await newSession({
            withSession: async (freshCtx) => {
              ext.lastCtx = freshCtx as unknown as typeof ext.lastCtx;
            },
          });
          if (result?.cancelled) {
            sender.send({
              type: "action_error",
              in_reply_to: msg.id,
              action: "session_new",
              error: "cancelled by extension hook",
            });
            return;
          }
          sender.send({ type: "action_ok", in_reply_to: msg.id, action: "session_new" });
          _resetSessionForNew(msg.id);
        } catch (e) {
          const emsg = String((e as Error)?.message ?? e ?? "");
          const stale = /stale|session replacement or reload/i.test(emsg);
          if (daemonMode && stale) {
            restartFresh();
            return;
          }
          sender.send({
            type: "action_error",
            in_reply_to: msg.id,
            action: "session_new",
            error: emsg || "session_new failed",
          });
        }
      })();
      break;
    }
    case "session_shutdown": {
      // shutdown() is a base-context action, so prefer the always-fresh
      // session_start context over a potentially stale captured command ctx.
      const actionCtx = (ext.lastEventCtx ?? ext.lastCtx) as ActionCtx | null;
      const accepted = handleSessionShutdown(actionCtx, sender, msg);
      if (accepted) {
        // The ack is already queued ahead of this frame: tell every attached
        // app immediately that this room is going offline, then close relay.
        _goIdle("shutdown");
        if (process.env["REMOTE_PI_DAEMON"] === "1") {
          // RPC only observes ctx.shutdown() after another RPC command or an
          // agent-settled event. An idle daemon may have neither, so retain a
          // clean-exit fallback. If SDK teardown starts first, ext.disposed
          // stands the fallback down and RPC finishes runtimeHost.dispose()
          // before exiting. A newly active turn likewise owns the wait via
          // agent_settled; never kill either lifecycle after a fixed delay.
          setTimeout(() => {
            if (ext.disposed || ext.agentRunActive) return;
            process.exit(0);
          }, 1000);
        }
      }
      break;
    }
    case "model_set": {
      const msCtx = (ext.lastEventCtx ?? ext.lastCtx) as ActionCtx | null;
      // Capture the guard-narrowed ext.pi into a const: the narrowing from
      // `if (!ext.pi) return` above does NOT survive into the `.then` closure
      // (mutable module-level let), but a const does.
      const pi = ext.pi;
      void _resolveRegistry(msCtx)
        .then((reg) => handleModelSet(pi, msCtx, reg, sender, msg, _persistModelDefault))
        .catch((err) => {
          // _resolveRegistry() rejected (e.g. ensureModelRegistry() failure).
          // Reply so the client isn't left waiting and the promise can't
          // reject unhandled — mirror handleModelSet's action_error shape.
          sender.send({
            type: "action_error",
            in_reply_to: msg.id,
            action: "model_set",
            error: err instanceof Error ? err.message : String(err),
          });
        });
      break;
    }
    case "thinking_set":
      handleThinkingSet(ext.pi, sender, msg);
      break;
    case "list_models": {
      // Plan/173 + Plan/181 — AGY's catalogue comes from the CLI on this
      // device, enriched with ~/.pi/piper/models.json profiles. On the agent
      // tool surface (`forAgentTool: true`):
      //   - `agent: "agy"` returns configured AGY models only (unless `include_all: true`).
      //   - `agent: undefined` returns Pi models PLUS configured AGY models when AGY is installed.
      //   - `agent: "pi"` returns Pi models only.
      // On the mobile app surface (`!forAgentTool`), each request stays
      // strictly single-agent (Pi or AGY) so the app picker never mixes lists.
      // The allowlist is agent-tool only: the app picker keeps the full AGY
      // list minus explicit `hidden: true` entries (plan/181).
      // Neither AGY reply carries `current`: AGY runs as a separate CLI
      // process, so the Pi session's current model is never an AGY model.
      const forAgentTool = opts?.forAgentTool === true;
      const includeAll = msg.include_all === true;
      const profiles = loadModelProfiles();
      const now = new Date();

      if (msg.agent === "agy") {
        void listAgyModels().then((r) => {
          if (r.ok) {
            const filtered = enrichAndFilterModels("agy", r.models, profiles, {
              includeAll,
              filterUnconfigured: forAgentTool && profiles.exists === true,
              now,
            });
            sender.send({
              type: "models_list",
              in_reply_to: msg.id,
              models: filtered.models,
              agent: "agy",
              ...(filtered.hiddenCount > 0 ? { agy_hidden_count: filtered.hiddenCount } : {}),
            });
          } else {
            sender.send({
              type: "error",
              in_reply_to: msg.id,
              code: "internal_error",
              message: r.message,
            });
          }
        }).catch((err: unknown) => {
          // Same net as the Pi branch below: a throw inside the chain must
          // still answer, or the app waits for its own timeout.
          sender.send({
            type: "error",
            in_reply_to: msg.id,
            code: "internal_error",
            message: err instanceof Error ? err.message : String(err),
          });
        });
        break;
      }

      const lmCtx = (ext.lastEventCtx ?? ext.lastCtx) as ActionCtx | null;
      const includeAgy = forAgentTool && msg.agent === undefined;
      const agyExtraPromise: Promise<{
        agy_models?: WireModel[];
        agy_available?: boolean;
        agy_hidden_count?: number;
      }> = includeAgy
        ? probeAgy()
          .then(async (hasAgy) => {
            if (!hasAgy) return {};
            const r = await listAgyModels();
            if (!r.ok) {
              // AGY is optional context here: the Pi list still answers, but a
              // signed-out or timing-out AGY must stay diagnosable in the log.
              console.warn(`[remote-pi] event=agy_models_unavailable reason=${r.message}`);
              return { agy_available: true };
            }
            const filtered = enrichAndFilterModels("agy", r.models, profiles, {
              includeAll,
              filterUnconfigured: true,
              now,
            });
            return {
              agy_available: true,
              agy_models: filtered.models,
              ...(filtered.hiddenCount > 0 ? { agy_hidden_count: filtered.hiddenCount } : {}),
            };
          })
          .catch((err: unknown) => {
            // A throw must not fail the Pi list, but it must not be invisible
            // either: a broken AGY install is otherwise undiagnosable.
            console.warn(
              `[remote-pi] event=agy_models_failed error=${err instanceof Error ? err.message : String(err)}`,
            );
            return {};
          })
        : Promise.resolve({});

      void Promise.all([_resolveRegistry(lmCtx), agyExtraPromise])
        .then(([reg, extraFields]) =>
          handleListModels(lmCtx, reg, sender, msg, { profiles, now, extraFields }),
        )
        .catch((err) => {
          // Mirror handleListModels' error envelope on registry-resolution
          // failure so the client gets a reply (no unhandled rejection).
          sender.send({
            type: "error",
            in_reply_to: msg.id,
            code: "internal_error",
            message: err instanceof Error ? err.message : String(err),
          });
        });
      break;
    }
  }
}

// ── Plan/161 — agent mesh session control ─────────────────────────────────────

/** Reply budget for the local dispatch collector. model_set/list_models
 *  refresh the registry from disk, so they get the same 30s the remote
 *  path (peer.request default) gets. */
const SESSION_ACTION_REPLY_TIMEOUT_MS = 30_000;

/**
 * Run one typed session action LOCALLY (self) and resolve with the single
 * ServerMessage reply the handlers emit (`action_ok` / `action_error` /
 * `models_list` / `error`). This is the bridge the plan/161 agent tools
 * use: index.ts wires it into `registerSessionControlTools` through the
 * lazy runtime, so a tool call executes the exact same
 * `_dispatchSessionAction` the mobile app's ClientMessages drive.
 *
 * Resolves with a synthetic `error` ServerMessage if no reply lands in
 * time (handlers reply exactly once per op; the timeout only guards a
 * pathological path that forgot to — e.g. the no-Pi guard below).
 */
export function _runSessionAction(msg: SessionActionMessage): Promise<ServerMessage> {
  return new Promise<ServerMessage>((resolve) => {
    if (!ext.pi) {
      resolve({
        type: "error",
        in_reply_to: msg.id,
        code: "internal_error",
        message: "session action unavailable (no active Pi session)",
      });
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({
        type: "error",
        in_reply_to: msg.id,
        code: "internal_error",
        message: `session action "${msg.type}" produced no reply within ${SESSION_ACTION_REPLY_TIMEOUT_MS}ms`,
      });
    }, SESSION_ACTION_REPLY_TIMEOUT_MS);
    const sink: ActionReplySender = {
      send(reply: ServerMessage) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(reply);
      },
    };
    _dispatchSessionAction(sink, msg, { forAgentTool: true });
  });
}

/**
 * Plan/161 — spawn a fresh Pi session in a (new or reused) git worktree
 * off `base` (default: this session's cwd) and open it in a visible
 * terminal. Pure composition of the plan/108 machinery: `createWorktree`
 * (branch validation, collision/reuse, `auto_start_relay` config so the
 * new session joins the mesh as its own room) + `openTerminalTab` running
 * `pi`, with the optional standard `--model <provider>/<id>` CLI flag.
 * Never throws — resolves ok:false with a message on any failure.
 */
export async function _spawnWorktreeSession(opts: {
  base?: string | null;
  branch?: string | null;
  provider?: string | null;
  model_id?: string | null;
  /** Plan/167 — spawn a transient `pi --mode rpc` child under the Piper
   *  supervisor instead of opening a visible terminal. */
  headless?: boolean;
  /** Plan/173 — which agent the new terminal runs (default Pi). `agy` starts
   *  `remote-pi agy` in the worktree and cannot be headless. */
  agent?: string | null;
  /** The thinking level the new Pi starts with (`pi --thinking <level>`).
   *  Valid without a model. Pi only: AGY has no thinking flag. */
  thinking?: string | null;
}): Promise<{ ok: boolean; message: string; path?: string; branch?: string }> {
  const base = opts.base && opts.base.trim() ? opts.base.trim() : (ext.myRoomMeta?.cwd ?? process.cwd());
  // ai-review #107 r2: `base` from a remote caller is an arbitrary path BY
  // DESIGN (ungated trust decision, 2026-11-08). It is not a shell-injection
  // vector (createWorktree uses array-args execFileSync) and createWorktree
  // rejects non-git bases (`git rev-parse --is-inside-work-tree`) — the same
  // guard the app's open_terminal path relies on.
  // Both-or-neither: a lone half can't compose a valid --model flag. The Pi
  // tool and the control envelope pass `null` for "no model", which must read
  // like absent: until plan/173 a model-less spawn through either of them was
  // refused with this very error (`null !== undefined`).
  const provider = opts.provider != null ? opts.provider.trim() : "";
  const modelId = opts.model_id != null ? opts.model_id.trim() : "";
  if ((provider !== "") !== (modelId !== "")) {
    return { ok: false, message: "spawn_worktree requires both provider and model_id (or neither)" };
  }
  if (provider !== "" && (!SAFE_MODEL_TOKEN.test(provider) || !SAFE_MODEL_TOKEN.test(modelId))) {
    return { ok: false, message: `invalid model identifier: ${provider}/${modelId}` };
  }
  const pickedModel = provider !== "" ? { provider, model_id: modelId } : null;
  // Plan/173 — an unknown agent is refused, never read as Pi.
  const agentRes = parseAgentKind(opts.agent);
  if (!agentRes.ok) return { ok: false, message: agentRes.message };
  const agent = agentRes.agent;
  if (agent === "agy" && opts.headless) {
    return {
      ok: false,
      message: "spawn_worktree cannot start AGY headless (AGY has no supervisor worker); omit headless.",
    };
  }
  // The thinking level is checked against the CLI's set before anything is
  // created. AGY has no thinking flag: refuse rather than start it and drop
  // the level silently, which would read as success.
  const pickedThinking = parseSpawnThinking(opts.thinking);
  if (!pickedThinking.ok) return { ok: false, message: pickedThinking.message };
  if (agent === "agy" && pickedThinking.level) {
    return { ok: false, message: "spawn_worktree cannot start AGY with a thinking level (AGY has no thinking flag); omit thinking." };
  }
  const thinking = pickedThinking.level;
  // Plan/173 — refuse an AGY model this device does not offer before a
  // worktree is created (see `startModelProblem`).
  if (agent === "agy") {
    const problem = await startModelProblem({ agent, model: pickedModel });
    if (problem) return { ok: false, message: problem };
  }
  const wt = createWorktree(base, opts.branch ?? null);
  if (!wt.ok || !wt.entry) return { ok: false, message: wt.message };
  if (opts.headless) {
    // Plan/167 — transient RPC child under the supervisor (plan/124
    // machinery) instead of a visible terminal. The supervisor injects its
    // own REMOTE_PI_DIRECT_CONFIG, so pass the worktree's seeded agent_name
    // explicitly: the headless peer then carries the SAME name the visible
    // path would have (`<worktree-path>@<agent_name>`).
    const agentName =
      loadLocalConfig(wt.entry.path).agent_name ?? defaultAgentName(wt.entry.path);
    const model = pickedModel ? `${pickedModel.provider}/${pickedModel.model_id}` : undefined;
    const address = `${wt.entry.path}@${agentName}`;
    try {
      const data = await callSupervisor({
        op: "start_transient",
        cwd: wt.entry.path,
        name: agentName,
        ...(model ? { model } : {}),
        ...(thinking ? { thinking } : {}),
      });
      // Plan/180 — reflect the freshly spawned headless worker immediately in
      // the footer statusline + Mesh Inspector even before it finishes booting.
      ext.pendingHeadlessSpawns.set(address, {
        address,
        cwd: wt.entry.path,
        name: agentName,
        ...(model ? { model } : {}),
        startedAt: Date.now(),
      });
      _ensureDelegationFooterWiring();
      _onMeshUiDataChanged();
      void _refreshSupervisorSnapshot();
      return {
        ok: true,
        path: wt.entry.path,
        branch: wt.entry.branch,
        message: data.started === false
          ? `Headless worker already running in ${wt.entry.path} (${wt.message}) — peer "${address}" in list_peers.`
          : `Spawned headless worker (no terminal): peer "${address}" appears in list_peers shortly. ` +
            `Send it a task with agent_send; end it with peer_session({ action: "shutdown", target }). ` +
            `While alive the supervisor auto-restarts it on crash (resuming its session). (${wt.message})`,
      };
    } catch (e) {
      // ai-review #113 M2 — the worktree already exists at this point; every
      // failure mode must say so, or a retry would silently re-tap into a
      // different worktree and the caller loses the path.
      const kept = `Worktree kept: ${wt.entry.path} (${wt.message}).`;
      if (e instanceof SupervisorOfflineError) {
        return {
          ok: false,
          message:
            "Piper Supervisor is not running — start it (pi-supervisord, or the " +
            "'Piper Supervisor' scheduled task) or spawn without headless. " + kept,
        };
      }
      return { ok: false, message: `headless spawn failed: ${e instanceof Error ? e.message : String(e)}. ${kept}` };
    }
  }
  const command = buildAgentCommand({
    agent,
    resume: { kind: "new" },
    model: pickedModel,
    thinking,
  });
  // Plan/173 — AGY draws into the detached tmux session before the first
  // attach, so it gets a canvas up front. Pi keeps the two-argument call of
  // the pre-173 path. Also pre-trust the newly created worktree in AGY CLI's
  // settings.json so unattended `spawn_worktree(agent: "agy")` sessions do
  // not stall on the interactive folder-trust prompt.
  if (agent === "agy") {
    try {
      const { ensureAgyWorkspaceTrusted } = await import("./session/agy_plugin.js");
      ensureAgyWorkspaceTrusted(wt.entry.path);
    } catch { /* best-effort — AGY still starts normally */ }
  }
  const outcome =
    agent === "agy"
      ? await openTerminalTab(wt.entry.path, command, { size: { ...AGY_TMUX_SIZE } })
      : await openTerminalTab(wt.entry.path, command);
  return {
    ok: outcome.ok,
    message: outcome.ok ? `${outcome.message} (${wt.message})` : outcome.message,
    ...(outcome.ok ? { path: wt.entry.path, branch: wt.entry.branch } : {}),
  };
}

/** Structural inbound-envelope surface `_handleControlEnvelope` needs. */
interface ControlEnvelopeLike {
  from: string;
  id: string;
  body?: unknown;
}

/** Structural peer surface for replying to a control envelope. The
 *  identity methods are optional so test fakes stay minimal; the real mesh
 *  peer provides both, enabling the self-address guard. */
interface ControlReplyPeer {
  send(to: string | string[], body: unknown, re?: string | null): Promise<void> | void;
  address?(): string;
  name?(): string;
}

/** Build the plan/28 ClientMessage variant for a control op, or null when
 *  the payload is incomplete (model_set without provider/model_id). */
export function _synthesizeSessionAction(
  ctrl: RpControlRequest["$rp_control"],
  id: string,
): SessionActionMessage | null {
  switch (ctrl.op) {
    case "session_compact":
      return { type: "session_compact", id };
    case "session_new":
      return { type: "session_new", id };
    case "list_models":
      // Plan/173 + Plan/181 — preserve explicit `agent` ("pi" or "agy") and
      // `include_all`; omitted `agent` yields combined Pi + configured AGY.
      return {
        type: "list_models",
        id,
        ...(ctrl.agent === "agy" || ctrl.agent === "pi" ? { agent: ctrl.agent } : {}),
        ...(ctrl.include_all === true ? { include_all: true } : {}),
      };
    case "session_shutdown":
      return { type: "session_shutdown", id, defer_if_busy: true };
    case "model_set":
      if (!ctrl.provider || !ctrl.model_id) return null;
      return { type: "model_set", id, provider: ctrl.provider, model_id: ctrl.model_id };
    default:
      return null;
  }
}

/**
 * Plan/161 — execute a `$rp_control` envelope on THIS peer and reply with
 * an `rp_control_result` envelope (`re` = request id). Called from the
 * `_cmdJoin` `peer.onMessage` interception BEFORE conversational delivery,
 * so a control request never enters the agent's LLM context.
 *
 * Ungated by the 2026-11-08 user decision (the mesh trust domain already
 * lets any peer steer another via ordinary messages);
 * `allow_remote_session_control:false` in the local config is the opt-out
 * kill-switch.
 */
export async function _handleControlEnvelope(
  peer: ControlReplyPeer,
  env: ControlEnvelopeLike,
  ctrl: RpControlRequest["$rp_control"],
  cwd: string,
): Promise<void> {
  // ai-review #107 r2: exactly ONE correlated reply per request — a throw
  // AFTER a successful reply must never emit a second `rp_control_result`
  // (the sender's pending map resolved on the first).
  let replied = false;
  const reply = (body: RpControlResult["rp_control_result"]) => {
    if (replied) return;
    replied = true;
    // LIVE-RUN finding (PR #107 e2e): a remote session_reset rebuilds the
    // target's mesh peer MID-FLIGHT — the deferred action_ok then hit the
    // TORN-DOWN peer, whose send() threw SYNCHRONOUSLY ("session peer not
    // connected"), and `void` does not catch sync throws → unhandled → the
    // target's pi CRASHED. A reply must never take the process down: sync
    // throws are swallowed, async rejections are detached, and the sender
    // simply hits its 30s request timeout while the reset itself succeeds.
    try {
      const p = peer.send(env.from, { rp_control_result: body }, env.id);
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch {
      // Peer gone (torn down by the very action we executed). Nothing to
      // rescue through the same broken pipe — log and stand down.
      console.error("[remote-pi] control reply dropped: peer disconnected");
    }
  };
  try {
    await _handleControlEnvelopeInner(peer, env, ctrl, cwd, reply);
  } catch (e) {
    // Before a reply this is the only error answer the sender ever gets;
    // after one, `replied` keeps this a no-op.
    reply({ ok: false, action: ctrl.op, error: `internal error: ${String(e)}` });
  }
}

async function _handleControlEnvelopeInner(
  _peer: ControlReplyPeer,
  _env: ControlEnvelopeLike,
  ctrl: RpControlRequest["$rp_control"],
  cwd: string,
  reply: (body: RpControlResult["rp_control_result"]) => void,
): Promise<void> {
  if (loadLocalConfig(cwd).allow_remote_session_control === false) {
    // Plan/171 (ai-review #120) — audit the kill-switch refusal for ask_notice
    // too: otherwise "owner opted out" looks in the room log exactly like a
    // notice that never arrived. Same line format as the op-specific refusals
    // below; written at the envelope level because the gate precedes the op
    // switch.
    if (ctrl.op === "ask_notice") {
      const auditTag = `open=${ctrl.open === true} room=${String(ctrl.room_id)} flow=${String(ctrl.flow_id)}`;
      const reason = "remote session control disabled on this peer (allow_remote_session_control:false)";
      _relayLog(ext.myRoomId, "ask_notice refused", `${auditTag} reason=${JSON.stringify(reason)}`);
    }
    reply({
      ok: false,
      action: ctrl.op,
      error: "remote session control disabled on this peer (allow_remote_session_control:false)",
    });
    return;
  }
  // Self-address guard (ai-review #107 r4): a control envelope whose sender
  // is this peer must never execute here. The Pi tools refuse self-targets
  // client-side, so this catches MCP/foreign senders that missed that check
  // — refuse with a typed error instead of executing (or answering a
  // misleading "no active Pi session" from the !ext.pi branch below).
  const selfAddr = typeof _peer.address === "function" ? _peer.address() : null;
  const selfName = typeof _peer.name === "function" ? _peer.name() : null;
  if ((selfAddr !== null && _env.from === selfAddr) || (selfName !== null && _env.from === selfName)) {
    reply({
      ok: false,
      action: ctrl.op,
      error: "self-addressed control refused — omit the target to control the local session",
    });
    return;
  }
  // Same no-Pi semantics as the router's guard: without a session there is
  // nothing to control, and `_dispatchSessionAction` would return silently,
  // leaving the sender to time out. Reply explicitly instead.
  if (!ext.pi) {
    reply({ ok: false, action: ctrl.op, error: "no active Pi session on this peer" });
    return;
  }
  // Plan/173 — a bad agent is refused for every op it may apply to, instead
  // of being read as Pi further down.
  if (ctrl.agent !== undefined) {
    const a = parseAgentKind(ctrl.agent);
    if (!a.ok) {
      reply({ ok: false, action: ctrl.op, error: a.message });
      return;
    }
  }
  switch (ctrl.op) {
    case "session_compact":
    case "session_new":
    case "session_shutdown":
    case "model_set":
    case "list_models": {
      const msg = _synthesizeSessionAction(ctrl, _env.id);
      if (!msg) {
        reply({ ok: false, action: ctrl.op, error: "model_set requires provider and model_id" });
        return;
      }
      // Sink translates the plan/28 ServerMessage reply into the envelope
      // body — the exact handlers the app path drives, no reimplementation.
      const sink: ActionReplySender = {
        send(sm: ServerMessage) {
          if (sm.type === "action_ok") {
            reply({ ok: true, action: ctrl.op });
          } else if (sm.type === "action_error") {
            reply({ ok: false, action: ctrl.op, error: sm.error });
          } else if (sm.type === "models_list") {
            reply({
              ok: true,
              action: ctrl.op,
              models: sm.models as WireModel[],
              ...(sm.current ? { current: sm.current as WireModel } : {}),
              ...(sm.agent ? { agent: sm.agent } : {}),
              ...(sm.agy_models ? { agy_models: sm.agy_models as WireModel[] } : {}),
              ...(sm.agy_available !== undefined ? { agy_available: sm.agy_available } : {}),
              ...(sm.agy_hidden_count !== undefined ? { agy_hidden_count: sm.agy_hidden_count } : {}),
              ...(sm.pi_hidden_count !== undefined ? { pi_hidden_count: sm.pi_hidden_count } : {}),
            });
          } else if (sm.type === "error") {
            reply({ ok: false, action: ctrl.op, error: sm.message });
          } else {
            // Defensive (ai-review #107): never swallow an unexpected reply
            // shape — the sender's peer.request() must get an answer, not a
            // silent 30s timeout.
            reply({ ok: false, action: ctrl.op, error: `unexpected reply shape: ${sm.type}` });
          }
        },
      };
      _dispatchSessionAction(sink, msg, { forAgentTool: true });
      return;
    }
    case "spawn_worktree": {
      const r = await _spawnWorktreeSession({
        base: ctrl.base ?? null,
        branch: ctrl.branch ?? null,
        provider: ctrl.provider ?? null,
        model_id: ctrl.model_id ?? null,
        headless: ctrl.headless === true,
        agent: ctrl.agent ?? null,
        thinking: ctrl.thinking ?? null,
      });
      reply({
        ok: r.ok,
        action: "spawn_worktree",
        message: r.message,
        ...(r.ok && r.path ? { path: r.path } : {}),
        ...(r.ok && r.branch ? { branch: r.branch } : {}),
        ...(!r.ok ? { error: r.message } : {}),
      });
      return;
    }
    case "ask_notice": {
      // Plan/170 — only the DEVICE DAEMON serves this op: its room is the
      // phone's always-on home base, and its _broadcastToActive rides the
      // plan/145 journal (a re-attaching phone catches up via report_seq).
      // A project session receiving one is a routing error — refuse with a
      // typed answer instead of broadcasting into the wrong room.
      // Plan/171 — every outcome is audited in this room's ext log
      // (`~/.pi/piper/ext-<room>.log`): a badge that never showed must be
      // tellable apart from a notice that never arrived.
      const auditTag = `open=${ctrl.open === true} room=${String(ctrl.room_id)} flow=${String(ctrl.flow_id)}`;
      if (ext.myRoomId !== DEVICE_ROOM) {
        const reason = "ask_notice is only served by the device daemon (device room)";
        _relayLog(ext.myRoomId, "ask_notice refused", `${auditTag} reason=${JSON.stringify(reason)}`);
        reply({ ok: false, action: "ask_notice", error: reason });
        return;
      }
      if (
        typeof ctrl.room_id !== "string" ||
        !ctrl.room_id ||
        typeof ctrl.flow_id !== "string" ||
        !ctrl.flow_id
      ) {
        const reason = "ask_notice requires room_id and flow_id";
        _relayLog(ext.myRoomId, "ask_notice refused", `${auditTag} reason=${JSON.stringify(reason)}`);
        reply({ ok: false, action: "ask_notice", error: reason });
        return;
      }
      const open = ctrl.open === true;
      const receipt = _broadcastReporting({
        type: "pending_ask",
        room_id: ctrl.room_id,
        flow_id: ctrl.flow_id,
        open,
        ...(typeof ctrl.title === "string" && ctrl.title ? { title: ctrl.title } : {}),
        ...(typeof ctrl.question_count === "number" ? { question_count: ctrl.question_count } : {}),
        ts: Date.now(),
      });
      _relayLog(
        ext.myRoomId,
        "pending_ask out",
        `open=${open} room=${ctrl.room_id} flow=${ctrl.flow_id} seq=${receipt.seq ?? "-"} epoch=${receipt.epoch ?? "-"} recipients=${receipt.recipients}`,
      );
      reply({
        ok: true,
        action: "ask_notice",
        ...(receipt.seq !== null ? { seq: receipt.seq, epoch: receipt.epoch ?? undefined } : {}),
        recipients: receipt.recipients,
      });
      return;
    }
    default:
      reply({ ok: false, action: ctrl.op as RpControlOp, error: `unknown op "${String((ctrl as { op?: unknown }).op)}"` });
  }
}

/**
 * Plan/168 — `daemon_control` served by a LIVE daemon (the normal serving
 * path is the room keeper inside the supervisor, which holds the device
 * room only while this daemon is dark). This path covers the race where the
 * daemon recovered between the app's "room is dark" decision and the send:
 *
 *  - `status` answers natively (own pid/uptime — fresher than any registry).
 *  - `restart` acks FIRST, then crash-exits (code 1) so the supervisor's
 *    crash-restart respawns with `--continue` — conversation continuity is
 *    preserved and the 500 ms window mirrors `restartFresh`'s reply-flush
 *    guarantee (ai-review #107 r5). Kill-switch mirrors session control.
 */
function handleDaemonControl(
  sender: ActionReplySender,
  msg: Extract<ClientMessage, { type: "daemon_control" }>,
): void {
  const cwd = ext.myRoomMeta?.cwd ?? process.cwd();
  if (loadLocalConfig(cwd).allow_remote_session_control === false) {
    sender.send({
      type: "action_error",
      in_reply_to: msg.id,
      action: "daemon_control",
      error: "remote session control disabled on this peer (allow_remote_session_control:false)",
    });
    return;
  }
  if (msg.op === "status") {
    sender.send({
      type: "action_ok",
      in_reply_to: msg.id,
      action: "daemon_control",
      result: {
        op: "status",
        daemons: [{
          id: msg.daemon ?? "device",
          cwd,
          state: "running",
          pid: process.pid,
          uptime_s: Math.floor(process.uptime()),
        }],
      },
    });
    return;
  }
  sender.send({
    type: "action_ok",
    in_reply_to: msg.id,
    action: "daemon_control",
    result: {
      op: "restart",
      daemon: msg.daemon ?? "device",
      restarted: true,
      note: "alive daemon self-restarting via supervisor crash-respawn",
    },
  });
  console.log("[remote-pi] daemon_control restart — exiting for supervisor respawn");
  setTimeout(() => process.exit(1), 500);
}

export function _routeClientMessageFrom(
  sender: PlainPeerChannel,
  msg: ClientMessage,
  ctx: Pick<ExtensionContext, "abort">,
): Promise<void> | void {
  // session_sync has its own internal guards — handle before the strict
  // pi-binding guard so a missing ext.pi doesn't drop the reply.
  if (msg.type === "session_sync") {
    return _handleSessionSync(sender, msg);
  }
  // Plan/145 — delivery-ledger report: same early-dispatch discipline as
  // session_sync (a missing ext.pi must not silence the ledger's reply).
  if (msg.type === "report_seq") {
    _handleReportSeq(sender, msg);
    return;
  }
  // Plan/158 — chunked agent_file fetch: early-dispatch, per-sender (like
  // session_sync/report_seq). The registry lives on disk, not in the Pi
  // runtime, so serving must not depend on ext.pi. Reply goes to the
  // requesting channel only — payload/error are never broadcast.
  if (msg.type === "agent_file_fetch") {
    void _handleAgentFileFetch(sender, msg).catch((err) => {
      // Unexpected failure (disk error mid-read, …): log + best-effort
      // `not_found` so the app's spinner always resolves.
      console.error(`[remote-pi] agent_file_fetch failed: ${err instanceof Error ? err.message : String(err)}`);
      try {
        sender.send({ type: "agent_file_error", in_reply_to: msg.id, file_id: msg.file_id, code: "not_found" });
      } catch { /* channel closing */ }
    });
    return;
  }
  if (msg.type === "cancel") {
    // Plan/189 — what the phone was told is queued must not run behind a Stop
    // (the PR promises it: the TUI returns queued input to its editor on
    // Escape). Taken BEFORE the abort: its turn_end/agent_end would drain them.
    const returned = _takeEchoedUnstarted();
    try {
      const aborted = _abortCurrentTurn(ctx);
      if (!aborted) {
        _restoreEchoedUnstarted(returned);
        sender.send({
          type: "error",
          code: "internal_error",
          in_reply_to: msg.id,
          message: "No active Pi context to abort",
        });
        return;
      }
      sender.send({ type: "cancelled", in_reply_to: msg.id, target_id: msg.target_id });
      _announceReturnedMessages(returned);
    } catch (err) {
      _restoreEchoedUnstarted(returned);
      sender.send({
        type: "error",
        code: "internal_error",
        in_reply_to: msg.id,
        message: `Abort failed: ${String(err)}`,
      });
    }
    return;
  }
  if (msg.type === "extension_ui_response") {
    // Plan/190 — a mirrored dialog answers by its rpui- id; every other id is
    // a pi-ask flow and goes to the bridge.
    if (ext.uiMirror?.respond(msg) !== true) ext.extensionUiBridge?.respond(msg);
    return;
  }
  if (!ext.pi) {
    // Issue #144 — a bare return here was one more way for a request to
    // vanish without a trace. The channel ends this request's wait and logs
    // the drop itself, so it is not reported as "no reply" a minute later.
    // (A test double may be a bare `{ send }`.)
    if (typeof sender.noteDrop === "function") {
      sender.noteDrop("id" in msg && typeof msg.id === "string" ? msg.id : undefined, "no-pi-bound");
    }
    return;
  }
  switch (msg.type) {
    case "queued_message_set": {
      const text = msg.text.trim();
      if (!text) {
        _clearQueuedItems(msg.id);
        break;
      }
      _upsertQueuedItem({ id: msg.id, text, editable: true, created_at: Date.now() });
      // Plan/189 — through the SDK gate (see _retryRefusedHandOffs).
      _retryRefusedHandOffs();
      break;
    }
    case "queued_message_clear":
      _clearQueuedItems(msg.target_id);
      break;
    case "user_message": {
      // Source-of-truth rebroadcast (plan/24 W2D fix). Echo the message
      // back to every attached owner (sender included) after the SDK accepts
      // the handoff, so optimistic app bubbles only confirm on real delivery.
      //   1. The sender's app waits for this echo to render (no eager
      //      local store), keeping all owners visually consistent.
      //   2. Other owners see what was said, not just the agent's reply.
      //   3. `id` is preserved verbatim, so future dedup logic on the app
      //      side can key off it.
      // The user_message is also recorded in ext.messageBuffer indirectly
      // via `pi.on("message_end")` after the SDK persists the turn — so
      // a later `session_sync` returns it in the history events.
      // Plan/30: echo any inline images too so every owner renders the same
      // image bubble. No-image path is byte-identical to before (no `images`
      // key on the wire).
      const requestedSteer = msg.streaming_behavior === "steer";
      const isFollowUp = msg.streaming_behavior === "followUp";
      // Plan/127 — a follow-up must NOT be inferred as steer; it queues
      // behind the running turn instead of injecting into it.
      const inferredBusySteer =
        !requestedSteer && !isFollowUp && ext.myRoomMeta?.working === true;
      const shouldSteer = requestedSteer || inferredBusySteer;
      // A reconnecting app can correctly send `steer` while our mirror has no
      // turn id (for example, the turn started while no owner was attached).
      // Also be defensive for clients that send a plain user_message while the
      // room is already working. Tell the SDK this is steering; otherwise it
      // rejects the message as a normal busy prompt. Seed a fallback id so
      // later chunks/done have a target instead of being dropped.
      //
      // Plan/189 — an attachment takes every path a text message takes:
      // steer, follow-up or a fresh turn. Until now a follow-up with an image
      // was rejected with `unsupported_followup_image`, and the phone dropped
      // it after its no-echo timeout.

      // Plan/189 (M6) — this id was accepted before: the phone did not see
      // the echo and the user sent the message again. Confirm it again, as
      // what it was, and do not run it twice.
      if (ext.handledMessageIds.has(msg.id)) {
        _echoUserMessage(msg, ext.handledMessageIds.get(msg.id) === true, true);
        break;
      }
      // Review F1 — noted here, before the first await. An attachment on an
      // idle Pi awaits its preview and a model override awaits its switch
      // before they are echoed: a repeat inside that window must not reach
      // the SDK twice. A refused handoff takes the id back out, so that a
      // retry can run.
      _rememberHandledMessage(msg, shouldSteer);

      // Plan/189 (M4c) — what arrived earlier still waits for the SDK, so it
      // goes first. Flush it now; what has to keep waiting, this message
      // waits behind.
      if (ext.heldUserMessages.length > 0 || _heldFlushRunning) {
        _retryRefusedHandOffs();
        if (ext.heldUserMessages.length > 0 || _heldFlushRunning) {
          _holdUserMessage(msg, shouldSteer, true, isFollowUp);
          break;
        }
      }

      // Plan/127 — follow-up while busy: hold the message and drain it on
      // turn_end so its turn is attributed to this id (not the running one).
      // "Busy" is recognized by EITHER signal: an active turn id OR
      // myRoomMeta.working — the reconnect state where the turn started while
      // no owner was attached, so we never learned its id. While idle, fall
      // through to a normal send below.
      if (isFollowUp && _isBusyForQueueDrain()) {
        ext.pendingFollowUps.push({
          id: msg.id,
          text: msg.text,
          ...(msg.images && msg.images.length > 0 ? { images: msg.images } : {}),
        });
        _echoUserMessage(msg, false);
        break;
      }

      // Plan/109 — one-shot model override: send this message with a different
      // model (new turn only; model is ignored while steering a running turn).
      if (msg.model && !shouldSteer) {
        // Plan/189 — gated like every other send (see below).
        if (!_sdkAcceptsPrompts()) {
          _holdUserMessage(msg, false, true, isFollowUp);
          break;
        }
        void _sendWithModelOverride(sender, msg);
        break;
      }

      // Plan/189 — the SDK takes no prompt while a manual compaction runs and
      // reports the rejection only to its host. Accept the message now (the
      // echo confirms the phone's bubble, so its no-echo timeout cannot eat
      // it) and hand it over as soon as the SDK is ready again.
      if (!_sdkAcceptsPrompts()) {
        _holdUserMessage(msg, shouldSteer, true, isFollowUp);
        break;
      }
      _handOffUserMessage(sender, msg, shouldSteer, true);
      break;
    }
    case "approve_tool":
      // Approval gate was removed (plano 10.2 revisado). Type kept in
      // ClientMessage for forward-compat with a future permissions model;
      // ignore silently if the app still sends it from an older build.
      break;
    case "ping":
      sender.send({ type: "pong", in_reply_to: msg.id });
      break;
    case "pair_request":
      // Already paired — ignore subsequent pair_request to maintain idempotency.
      // (Token is already consumed and peer is in peers.json.)
      break;
    // Plan/28 + plan/161 — typed session actions. The whole dispatch (dep
    // injection: sender, ext.pi, ext.lastEventCtx/lastCtx, registry, daemon
    // recovery) lives in `_dispatchSessionAction` so the app path (this
    // router) and the agent mesh control path (plan/161 `$rp_control`
    // envelopes) execute IDENTICAL code with identical side effects.
    case "session_compact":
    case "session_new":
    case "session_shutdown":
    case "model_set":
    case "thinking_set":
    case "list_models":
      _dispatchSessionAction(sender, msg);
      break;
    // Plan/107 — on-demand git status snapshot. Runs `git status` in the
    // session cwd (the one already reported in room_meta) and replies with
    // git_status_result; the relay forwards it verbatim (no relay change).
    case "git_status_request":
      void handleGitStatus(sender, msg, ext.myRoomMeta?.cwd ?? null);
      break;
    // Plan/108 — open a new terminal at a project folder (remote `/ps
    // clone`). Spawns wt.exe / Start-Process in the resolved cwd; replies
    // open_terminal_result (ok:false on unsupported platform / bad path).
    case "open_terminal_request":
      void handleOpenTerminal(sender, msg, ext.myRoomMeta?.cwd ?? null);
      break;
    // Plan/112 — worktree tracking: list tracked worktrees (reconciled) and
    // remove one by id (git worktree remove + branch delete + registry prune).
    case "list_worktrees_request":
      handleListWorktrees(sender, msg);
      break;
    case "remove_worktree_request":
      handleRemoveWorktree(sender, msg);
      break;
    // Plan/158 — the PC forgets a past session: prune the rooms.json entry
    // (keeper releases the room on its next sweep → no more resurrection)
    // and optionally delete the transcripts. Device-daemon served, like the
    // other offline-session actions.
    case "forget_room_request":
      handleForgetRoom(sender, msg, { releaseRoom: _claimRoomFromKeeper });
      break;
    // Plan/121 — list git projects discovered under the configured roots
    // (device daemon serves this so the phone can show a Projects list with
    // no live pi). Spawn-from-project reuses open_terminal_request.
    case "list_projects_request":
      handleListProjects(sender, msg);
      break;
    // Plan/168 — supervisor-level repair. Normally served by the room keeper
    // (inside the supervisor) while the device daemon is dark; THIS path is
    // the race where the daemon is alive: status answers natively, restart
    // acks then crash-exits so the supervisor respawns with --continue.
    case "daemon_control":
      handleDaemonControl(sender, msg);
      break;
    // api.changeLayout — apply a named `.ckp` layout via the Cockpit CLI
    // (orchestrate). Served by the device daemon like the other actions.
    case "change_layout_request":
      void handleChangeLayout(sender, msg);
      break;
    // Plan/124 — bring an offline session back to life in its own cwd: the
    // device daemon opens a visible terminal there that resumes the room's
    // stored Pi session (plan/152, issue #149). No new worktree, no pin.
    // Issue #149 — every start leaves one line in this session's ext log.
    case "start_session_request":
      void handleStartSession(
        sender,
        msg,
        (event, detail) => _relayLog(ext.myRoomId, event, detail),
        // Issue #142 — the local roster, for the second-writer check.
        { livePeers: () => _liveLocalPeers() },
      );
      break;
    // Plan/173 — the paired device describes itself (host class, terminal
    // kind, startable agents, version) for the app's start sheet.
    case "device_info_request":
      void handleDeviceInfo(sender, msg);
      break;
    // Plan/149 — store (or clear) a session's GitHub ref. Two paths in one
    // handler: the LIVE session (room_id is ours → room_meta push + registry)
    // and the device daemon (any other room_id → registry-only, so the manual
    // link works while the session is offline).
    case "set_session_ref_request":
      handleSetSessionRef(sender, msg);
      break;
    // Plan/157 — redeem one z.ai quota reset card (app confirm button).
    // Destructive + provider-billed: single-flight, fresh inventory,
    // one-shot requestId, no retry (see handlePlanResetCard).
    case "plan_reset_card_request":
      void handlePlanResetCard(sender, msg);
      break;
  }
}

/** Plan/149 — set_session_ref_request handler (see the switch case above). */
function handleSetSessionRef(
  sender: ActionReplySender,
  msg: Extract<ClientMessage, { type: "set_session_ref_request" }>,
): void {
  // PR #71 review — two-slot contract: a manual input (pasted URL/#N or an
  // accepted chat suggestion) carries ONE populated slot. mergeManualRef
  // retains the OTHER slot of the stored ref, so accepting a PR after
  // linking an issue keeps both instead of replacing the whole ref.
  let manualRef: WireGhRef | null = msg.gh_ref ? { ...msg.gh_ref, source: "manual" as const } : null;
  try {
    if (ext.myRoomId && msg.room_id === ext.myRoomId) {
      // Live-session path: update the cached meta, push the patch, persist.
      // Applying a (or clearing the) ref also drops any pending chat
      // suggestion — it was just consumed or explicitly overruled.
      manualRef = mergeManualRef(ext.myRoomMeta?.gh_ref ?? null, manualRef);
      if (ext.myRoomMeta) {
        ext.myRoomMeta = { ...ext.myRoomMeta, gh_ref: manualRef, gh_suggestion: null };
      }
      if (ext.relay && ext.myRoomId) {
        ext.relay.sendControl({
          type: "room_meta_update",
          room_id: ext.myRoomId,
          meta: { gh_ref: manualRef, gh_suggestion: null },
        });
      }
      try { upsertRoomMeta(msg.room_id, { ghRef: manualRef }); } catch { /* best-effort */ }
      sender.send({ type: "set_session_ref_result", in_reply_to: msg.id, ok: true });
      return;
    }
    // Device-daemon path: registry-only write (the target room's meta
    // refreshes when its session reconnects or the keeper re-announces).
    // The merge reads the registry entry's CURRENT ref (the offline truth).
    let currentRef: WireGhRef | null = null;
    if (manualRef) {
      try {
        currentRef = readRoomsRegistry().get(msg.room_id)?.ghRef ?? null;
      } catch { /* best-effort read; merge degrades to replace */ }
      manualRef = mergeManualRef(currentRef, manualRef);
    }
    let updated: RoomsRegistryEntry | null;
    try {
      updated = upsertRoomMeta(
        msg.room_id,
        { ghRef: manualRef },
        undefined,
        msg.cwd ?? undefined,
      );
    } catch {
      updated = null;
    }
    if (!updated) {
      sender.send({
        type: "set_session_ref_result",
        in_reply_to: msg.id,
        ok: false,
        message: "unknown room (never registered on this PC)",
      });
      return;
    }
    sender.send({ type: "set_session_ref_result", in_reply_to: msg.id, ok: true });
  } catch (err) {
    sender.send({
      type: "set_session_ref_result",
      in_reply_to: msg.id,
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Backward-compatible shim for legacy callers + tests that didn't track
 * a specific sender channel. Routes to the most recently attached owner,
 * mirroring the pre-W2D singleton behavior.
 */
export function routeClientMessage(
  msg: ClientMessage,
  ctx: Pick<ExtensionContext, "abort">,
): Promise<void> | void {
  const fallback = [...ext.activePeers.values()].pop();
  if (!fallback) return;
  return _routeClientMessageFrom(fallback, msg, ctx);
}

// ── session_sync handler + helpers ────────────────────────────────────────────

/**
 * `session_sync` is a per-sender query: the owner asking gets the reply,
 * not the whole broadcast. Otherwise a session_sync from owner A would
 * also dump history to owner B's wire — duplicate traffic + the wrong
 * `in_reply_to`.
 */
async function _handleSessionSync(
  sender: PlainPeerChannel,
  msg: Extract<ClientMessage, { type: "session_sync" }>,
): Promise<void> {
  _sendQueuedState(sender);
  if (ext.sessionStartedAt === null) {
    sender.send({
      type: "session_history",
      in_reply_to: msg.id,
      session_started_at: 0,
      events: [],
      eos: true,
      truncated: false,
      current_seq: 0,
    });
    return;
  }

  // Plan/128 — the durable `.jsonl` is the source of truth; page backward via
  // the `before` cursor, merged with the live in-RAM tail. On any failure we
  // fall back to serving the RAM tail (today's behavior) so a corrupt or
  // unreadable transcript never blocks a sync reply.
  let events: SessionHistoryEvent[] = [];
  let hasMore = false;
  let nextBefore: string | undefined;
  // Plan/145 (review): capture the ledger watermark BEFORE the async page.
  // Frames broadcast during the await are absent from the snapshot (it only
  // covers completed transcript messages), so reading ext.roomSeq AFTER the
  // await would acknowledge frames the app never received — its cursor would
  // jump past the hole and no report/replay could ever fill it. The pre-await
  // watermark can only UNDERSTATE coverage (those frames sit in the journal
  // and replay on the next report_seq) — never overstate it.
  const seqWatermark = ext.roomSeq;
  try {
    const page = await _pageHistory(msg.before, msg.limit);
    events = page.events;
    hasMore = page.hasMore;
    nextBefore = page.nextBefore;
  } catch {
    // File index unavailable — serve the RAM tail's newest slice. We can't emit
    // a paging cursor here, so report has_more=false (an honest "no further
    // paging available") rather than dangle a load-more affordance that
    // `loadMore` would no-op on (it guards on `nextBefore == null`).
    const max = _getSyncLimit();
    const fallback = _mapAgentMessagesToEvents(
      ext.messageBuffer,
      undefined,
      ext.piSessionId,
    );
    events = fallback.slice(-max);
    hasMore = false;
  }

  const reply: Extract<ServerMessage, { type: "session_history" }> = {
    type: "session_history",
    in_reply_to: msg.id,
    session_started_at: ext.sessionStartedAt,
    events,
    eos: true,
    truncated: hasMore, // back-compat alias of `has_more` for older clients
    has_more: hasMore,
    // Plan/145 — the app re-baselines its ledger cursor to this after the
    // merge, closing the sync race (a frame broadcast mid-compute is either
    // in the snapshot or applies as current_seq + 1).
    current_seq: seqWatermark,
  };
  if (nextBefore !== undefined) reply.next_before = nextBefore;
  sender.send(reply);

  // Plan/100 — replay ask_user flows still awaiting an answer. The bridge
  // broadcasts `started` once; a peer that connects afterwards would otherwise
  // see the tool call as plain history text while the desktop stays blocked on
  // the TUI dialog (reproduced: close the app, fire ask_user, reopen → no
  // sheet). Sent AFTER the history so the modal opens over a synced chat, and
  // per-sender like the rest of this handler — a sync from owner A must not
  // pop a modal on owner B. Flows past FLOW_TTL_MS are already gone from the
  // bridge, so an abandoned flow is never resurrected.
  for (const req of ext.extensionUiBridge?.pendingRequests() ?? []) {
    sender.send(req);
  }
  // Plan/190 — open mirrored dialogs ride the same replay.
  for (const req of ext.uiMirror?.pendingRequests() ?? []) {
    sender.send(req);
  }
}

/**
 * Plan/128 — serve one backward page of session history from the durable
 * `.jsonl` index, merged with the live in-RAM tail, honoring the `before`
 * cursor. See `session/file_index.ts` for the index/cache/cursor codec.
 *
 * Unified view: file entries (ts-sorted — the file is append-only ⇒ byteOffset
 * order == ts order) ts-MERGED with RAM-supplement entries (`messageBuffer`
 * items NOT already in the file index: synthetic compaction markers + not-yet-
 * flushed messages, also ts-sorted). A merge (not concatenation) is required
 * because compaction markers are synthetic and interspersed chronologically
 * (a compaction fires mid-session), so a supplement entry can sit between two
 * file entries. Cost is O(N+M) metadata merge + O(page) disk reads.
 */
async function _pageHistory(
  before: string | undefined,
  clientLimit: number | undefined,
): Promise<{ events: SessionHistoryEvent[]; hasMore: boolean; nextBefore?: string }> {
  const serverMax = _getSyncLimit();
  const limit = Math.max(1, Math.min(clientLimit ?? serverMax, serverMax));

  // Resolve + lazily refresh the durable index (cache hit / tail-scan / rebuild).
  const ref = resolveCurrentSessionFile(process.cwd());
  let idx = ext.historyIndex;
  if (ref) {
    try {
      idx = await refreshIndex(idx, ref);
      ext.historyIndex = idx;
    } catch {
      idx = null; // unreadable file → serve the RAM tail only
    }
  } else if (idx) {
    idx = null;
    ext.historyIndex = null;
  }

  type Slot = { kind: "file"; ts: number; role: string; offset: number; byteLen: number } | { kind: "ram"; ts: number; role: string; bufIndex: number };
  // File slots are ts-sorted (the file is append-only ⇒ byteOffset order == ts
  // order); RAM-supplement slots are ts-sorted (messageBuffer is append-only ⇒
  // chronological). Synthetic compaction markers live only in the RAM tail and
  // are interspersed chronologically (a compaction fires mid-session), so we
  // ts-MERGE the two sorted sequences rather than concatenate. Cost is O(N+M)
  // over metadata only — no message bodies, no per-row reads.
  const fileSlots: Slot[] = [];
  if (idx) for (const fe of idx.entries) fileSlots.push({ kind: "file", ts: fe.ts, role: fe.role, offset: fe.byteOffset, byteLen: fe.byteLen });
  const ramSlots: Slot[] = [];
  for (let i = 0; i < ext.messageBuffer.length; i++) {
    const m = ext.messageBuffer[i];
    if (!idx || !idx.keys.has(`${_tsOf(m)}:${_roleOf(m)}`)) {
      ramSlots.push({ kind: "ram", ts: _tsOf(m), role: _roleOf(m), bufIndex: i });
    }
  }
  const slots: Slot[] = [];
  let fi = 0;
  let ri = 0;
  while (fi < fileSlots.length && ri < ramSlots.length) {
    slots.push(fileSlots[fi]!.ts <= ramSlots[ri]!.ts ? fileSlots[fi++]! : ramSlots[ri++]!);
  }
  while (fi < fileSlots.length) slots.push(fileSlots[fi++]!);
  while (ri < ramSlots.length) slots.push(ramSlots[ri++]!);

  // Decode cursor → position of the boundary entry in the unified (ts-sorted)
  // list; the page is the `limit` entries strictly older than it.
  const cursor = decodeCursor(before);

  // Plan/128 (review C3) — the index cap drops the oldest metadata; a cursor
  // at/below the retained floor can't be served from `idx.entries`. Stream the
  // file from offset 0 to serve those on-disk entries so paging below the cap
  // still works (the durable-full-history promise holds past INDEX_MAX). Only
  // runs when capped AND the cursor is a file offset at/below the floor; the
  // common path stays index-based. A read error here propagates to the outer
  // handler's RAM fallback (review C4).
  if (
    idx &&
    idx.olderDropped &&
    cursor &&
    cursor.kind === "off" &&
    idx.entries.length > 0 &&
    cursor.offset <= idx.entries[0]!.byteOffset
  ) {
    const streamed = await streamPageBefore(idx.path, { kind: "off", offset: cursor.offset }, limit);
    if (streamed) {
      const pageMsgs = streamed.entries.length > 0
        ? await readMessages(idx.path, streamed.entries)
        : [];
      const precedingUserId = streamed.precedingUserTs != null ? `sync_${streamed.precedingUserTs}` : undefined;
      return {
        events: _mapAgentMessagesToEvents(pageMsgs, precedingUserId, ext.piSessionId),
        hasMore: streamed.hasMore,
        nextBefore: streamed.nextBefore ? encodeCursor(streamed.nextBefore) : undefined,
      };
    }
    // stream read failed → fall through; the index path degrades gracefully.
  }

  let endIdx: number;
  if (!cursor) {
    endIdx = slots.length;
  } else {
    endIdx = slots.findIndex((s) =>
      cursor.kind === "off"
        ? s.kind === "file" && s.offset === cursor.offset
        : s.kind === "ram" && s.bufIndex === cursor.index,
    );
    if (endIdx === -1) {
      // cursor entry no longer in the (possibly cap-dropped) index: its older
      // neighbors sit below the cap and need a cold re-scan — signal "no more".
      return { events: [], hasMore: false };
    }
  }

  const startIdx = Math.max(0, endIdx - limit);
  const pageSlots = slots.slice(startIdx, endIdx);
  // Plan/128 (review C3) — `olderDropped` means older entries remain on disk
  // even when the page reaches the index floor (startIdx === 0); advertise
  // has_more and point nextBefore at the floor so the next page streams below it.
  const hasMore = startIdx > 0 || idx?.olderDropped === true;
  const nextBefore = hasMore && slots.length > 0 ? _slotCursor(slots[Math.max(0, startIdx)]!) : undefined;

  // Plan/128 (review C2) — seed the mapper with the user id immediately BEFORE
  // the page so an assistant at the page start (whose user msg sits in an older
  // page) still replies to the right id. `sync_<ts>` is stable (derived from the
  // user msg's ts), so the assistant's merge key is invariant under page shifts.
  let precedingUserId: string | undefined;
  for (let i = Math.min(startIdx, slots.length) - 1; i >= 0; i--) {
    if (slots[i]!.role === "user") {
      precedingUserId = `sync_${slots[i]!.ts}`;
      break;
    }
  }

  // Read page messages: file byte-ranges in one batch + RAM entries directly.
  const pageFileEntries = pageSlots
    .filter((s): s is Extract<Slot, { kind: "file" }> => s.kind === "file")
    .map<FileIndexEntry>((s) => ({ byteOffset: s.offset, byteLen: s.byteLen, ts: 0, role: "" }));
  const fileMsgByOffset = new Map<number, BufferMsg>();
  if (idx && pageFileEntries.length > 0) {
    // Plan/128 (review C4) — let a range-read failure propagate to the outer
    // handler's RAM fallback. Swallowing it would advance next_before/has_more
    // over an empty/partial page, making the client skip undelivered events.
    const msgs = await readMessages(idx.path, pageFileEntries);
    for (let i = 0; i < pageFileEntries.length; i++) {
      if (msgs[i]) fileMsgByOffset.set(pageFileEntries[i].byteOffset, msgs[i]);
    }
  }

  const pageMsgs: BufferMsg[] = [];
  for (const s of pageSlots) {
    if (s.kind === "ram") {
      // The buffer may have been cleared (e.g. `session_new`) during the
      // read await above; skip stale indices instead of pushing `undefined`.
      const m = ext.messageBuffer[s.bufIndex];
      if (m) pageMsgs.push(m);
    } else {
      const m = fileMsgByOffset.get(s.offset);
      if (m) pageMsgs.push(m);
    }
  }

  const events = _mapAgentMessagesToEvents(
    pageMsgs,
    precedingUserId,
    ext.piSessionId,
  );

  // Plan/158 — merge this session's agent_file refs into the page timeline.
  // Page span: [slots[startIdx].ts, slots[endIdx].ts) — lower bound inclusive
  // at the page's oldest entry, upper bound exclusive at the boundary slot
  // ABOVE the page (the paged request's cursor slot; +∞ on the newest page).
  // The oldest page (startIdx == 0) extends its lower bound to -∞ so pushes
  // made before the first transcript entry still surface. Refs outside the
  // span belong to a neighboring page of the same session. Metadata only —
  // no base64 ever enters a history payload (asserted in tests).
  if (ref) {
    const lowerBoundTs = startIdx === 0 ? Number.NEGATIVE_INFINITY : slots[startIdx]!.ts;
    const upperBoundTs = endIdx < slots.length ? slots[endIdx]!.ts : Number.POSITIVE_INFINITY;
    const refEvents: SessionHistoryEvent[] = [];
    for (const e of loadRegistryEntries(registryPathForSession(ref.path))) {
      if (e.ts < lowerBoundTs || e.ts >= upperBoundTs) continue;
      refEvents.push({
        ts: e.ts,
        type: "agent_file_ref",
        file_id: e.fileId,
        kind: e.kind as "markdown" | "text" | "pdf" | "html" | "mermaid" | "file",
        ...(e.mime ? { mime: e.mime } : {}),
        ...(e.name ? { name: e.name } : {}),
        ...(e.bytes ? { bytes: e.bytes } : {}),
        ...(e.caption ? { caption: e.caption } : {}),
        ...(e.allowNetwork ? { allow_network: true } : {}),
        ...(e.viewer ? { viewer: e.viewer } : {}),
      });
    }
    if (refEvents.length > 0) {
      events.push(...refEvents);
      events.sort((a, b) => a.ts - b.ts); // stable: keeps transcript order on ties
    }
  }

  return { events, hasMore, nextBefore };
}

function _tsOf(m: BufferMsg): number {
  return typeof m.timestamp === "number" && Number.isFinite(m.timestamp) ? m.timestamp : 0;
}
function _roleOf(m: BufferMsg): string {
  return typeof m.role === "string" ? m.role : "";
}
function _slotCursor(slot: { kind: "file"; offset: number } | { kind: "ram"; bufIndex: number }): string {
  return slot.kind === "file"
    ? encodeCursor({ kind: "off", offset: slot.offset })
    : encodeCursor({ kind: "ram", index: slot.bufIndex });
}

/**
 * Resets the Pi-side session view after a SUCCESSFUL `session_new`. The app's
 * New Session clears its local store on `action_ok`, but that alone isn't
 * durable: `ext.messageBuffer` (which answers `session_sync`) is append-only and
 * `ext.sessionStartedAt` is stamped once, so a later reconnect/restart would
 * replay the OLD history. We clear the buffer, restamp the clock, and
 * broadcast an EMPTY `session_history` — the exact shape `_handleSessionSync`
 * sends, just with `events: []` — so every attached owner drops the stale
 * conversation. The app's `_applyHistory` substitutes its cache wholesale, so
 * no new app-side code is needed.
 *
 * Unlike a per-request session_history reply (which must go to the sender
 * channel only — see `_broadcastToActive`), this is an intentional fan-out:
 * a new session is global state, so every owner must see the reset.
 */
function _resetSessionForNew(inReplyTo: string): void {
  ext.messageBuffer = [];
  ext.historyIndex = null; // new session rotates to a new `.jsonl`; drop the cache
  ext.pendingSteers = [];
  // Review F2 — none of these runs in this session: their ids go with them.
  _forgetHandledMessages([...ext.pendingFollowUps, ...ext.heldUserMessages]);
  ext.pendingFollowUps = [];
  // Plan/189 — another session: nothing held may cross into it.
  _forgetHeldUserMessages();
  // Plan/178 — another session, or none: forget the pending links and the
  // map. The map is read back from the file when history is next served.
  ext.messageOrigins = createOriginState();
  ext.lastConsumedSteerText = null;
  _resetQueuedItems({ broadcast: true });
  ext.sessionStartedAt = Date.now();
  // Plan/145 — the ledger restarts with the epoch: old-session frames must
  // never replay into the new session, and the next broadcast is seq 1.
  ext.roomSeq = 0;
  ext.roomJournal = [];
  _broadcastToActive({
    type: "session_history",
    in_reply_to: inReplyTo,
    session_started_at: ext.sessionStartedAt,
    events: [],
    eos: true,
    truncated: false,
  });
}


/**
 * Plan/30: extract `ImageContent` blocks ({type:"image", data, mimeType}) from
 * an SDK message's content and map them to the wire shape (`mimeType` → `mime`).
 * Used by the history mapper so a re-synced image bubble keeps its bytes —
 * `stringifyContent` only pulls text and would otherwise drop the image.
 */
function _imagesFromContent(content: unknown): WireImage[] {
  if (!Array.isArray(content)) return [];
  const out: WireImage[] = [];
  for (const c of content) {
    if (!c || typeof c !== "object") continue;
    const block = c as { type?: string; data?: unknown; mimeType?: unknown };
    if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
      out.push({ data: block.data, mime: block.mimeType });
    }
  }
  return out;
}

/**
 * Maps SDK AgentMessage[] (UserMessage / AssistantMessage / ToolResultMessage)
 * into the flat SessionHistoryEvent[] shape consumed by the app.
 *
 * Caveats (see report): in_reply_to of agent_message is the *last* user_input
 * id seen in a linear scan — fine for typical conversational flow but not
 * a perfect reconstruction of multi-turn ordering when tools interleave.
 * Stable id for user_input is `sync_<timestamp>`.
 */
export function _mapAgentMessagesToEvents(
  messages: BufferMsg[],
  precedingUserId: string | undefined,
  // Plan/178 — the session the rows belong to. Known since session_start,
  // unlike the session file, which the SDK writes only after the first row.
  // Left out, the in-memory links are all that is read (tests call it so).
  sessionId: string | null = null,
): SessionHistoryEvent[] {
  const events: SessionHistoryEvent[] = [];
  // Plan/128 (review C2) — seed with the user id immediately before this page
  // (passed by _pageHistory) so an assistant at the page start replies to a
  // stable id instead of a page-boundary-dependent fallback.
  let lastUserId: string | null = precedingUserId ?? null;

  for (const m of messages) {
    const ts = typeof m.timestamp === "number" ? m.timestamp : 0;

    if (m.role === "compaction") {
      // Plan/32: re-render the compaction notice on history re-sync.
      events.push({
        ts,
        type: "compaction",
        summary: typeof m.content === "string" ? m.content : "",
        tokens_before: typeof m.tokensBefore === "number" ? m.tokensBefore : 0,
      });
    } else if (m.role === "user") {
      const id = `sync_${ts}`;
      lastUserId = id;
      // Plan/30: keep any image blocks so a re-sync rebuilds the bubble. The
      // bytes are already in ext.messageBuffer; only attach `images` when present
      // so the text-only path stays byte-identical (no `images` key).
      const images = _imagesFromContent(m.content);
      const ev: SessionHistoryEvent = {
        ts,
        type: "user_input",
        id,
        text: stringifyContent(m.content),
      };
      if (images.length > 0) ev.images = images;
      // Plan/178 — the app message this row came from, when it came from
      // one. A phone that missed the echo learns from history that its
      // message arrived.
      const originId = lookupOrigin(ext.messageOrigins, sessionId, ts, piperHomeDir());
      if (originId) ev.origin_id = originId;
      events.push(ev);
    } else if (m.role === "assistant") {
      const content = Array.isArray(m.content) ? m.content : [];
      const usage = m.usage
        ? { input_tokens: m.usage.input ?? 0, output_tokens: m.usage.output ?? 0 }
        : undefined;
      // Plan/145 (verification round) — unique stable id per text block.
      // The legacy key (`in_reply_to` = last user id) collapses multi-block
      // turns on the receiver: blocks 2..n share block 1's key and are
      // dropped as "already have it". `amsg_<ts>` (+ `_<n>` for extra
      // blocks of one message) is stable across re-syncs (same buffer
      // order) and unique per block. `in_reply_to` keeps its reply-context
      // meaning for older apps.
      let blockNo = 0;
      for (const raw of content) {
        if (!raw || typeof raw !== "object") continue;
        const block = raw as { type?: string; text?: unknown; id?: unknown; name?: unknown; arguments?: unknown };
        if (block.type === "text") {
          const text = String(block.text ?? "");
          if (!text) continue;
          blockNo++;
          const id = blockNo === 1 ? `amsg_${ts}` : `amsg_${ts}_${blockNo}`;
          const ev: SessionHistoryEvent = {
            ts,
            type: "agent_message",
            in_reply_to: lastUserId ?? `sync_${ts}`,
            id,
            text,
            ...(usage ? { usage } : {}),
          };
          events.push(ev);
        } else if (block.type === "toolCall") {
          events.push({
            ts,
            type: "tool_request",
            tool_call_id: String(block.id ?? ""),
            tool: String(block.name ?? ""),
            args: (block.arguments as Record<string, unknown>) ?? {},
          });
        }
      }
    } else if (m.role === "toolResult") {
      // Same helper as the live `tool_execution_end` broadcast → live == re-sync.
      const text = stringifyToolResult(m.content);
      const tcid = String(m.toolCallId ?? "");
      // Plan/172 — replay the SDK's recorded wall time so the app derives the
      // execution start (`ts - duration_ms`) exactly as it does for a live
      // call. Absent on legacy sessions (older SDK never recorded it).
      const timing = _durationMsField((m as { durationMs?: unknown }).durationMs);
      events.push(
        m.isError
          ? { ts, type: "tool_result", tool_call_id: tcid, error: text, ...timing }
          : { ts, type: "tool_result", tool_call_id: tcid, result: text, ...timing },
      );
    }
  }

  return events;
}

// ── Standalone CLI ────────────────────────────────────────────────────────────

/**
 * `remote-pi restart-supervisor` — restarts the `pi-supervisord` PROCESS
 * (not the daemons). The supervisor is a long-running Node process with no
 * hot-reload, so after a `dist` rebuild the old code keeps running until the
 * process is restarted. The Cockpit "Restart supervisor" button shells out to
 * this; the OS-specific restart lives in `daemon/restart.ts` so the app stays
 * cross-platform.
 *
 * Restarting the supervisor re-spawns every daemon as a side effect. Since
 * PR #126 the restart is VERIFIED (pid before and after) and falls back to
 * stopping an instance the service does not own; exits 0 only when a new
 * supervisor answered (the Cockpit detects failure by exit code).
 */
export { restartSupervisorCommand as _restartSupervisorCommand } from "./daemon/restart.js";
export type { RestartStep } from "./daemon/restart.js";

function _isDirectRun(): boolean {
  try {
    return fileURLToPath(import.meta.url) === realpathSync(process.argv[1] ?? "");
  } catch {
    return false;
  }
}

/**
 * Read-only probe of the local UDS broker for the mesh roster, backing
 * `remote-pi peers`. Opens a raw connection to `sockPath`, sends a single
 * unregistered `list_peers` request, and resolves with the peer names from the
 * broker's reply (local UDS peers + cross-PC `<pc>:<peer>` entries).
 *
 * The probe deliberately does NOT register as a peer: the broker answers
 * observer probes without assigning a name or broadcasting peer_joined/left
 * (see Broker._tryObserverProbe), so a shell query never perturbs the mesh —
 * no phantom peer flashes in anyone's roster, local or cross-PC.
 *
 * Resolves null when no broker is reachable (connection refused / no socket
 * file — i.e. no Pi or daemon is leading the mesh on this machine), or on
 * timeout, so the caller can print an "offline" message instead of an empty
 * roster.
 */
export async function probeListPeers(
  sockPath: string,
  timeoutMs = 2000,
): Promise<string[] | null> {
  const { createConnection } = await import("node:net");
  return new Promise<string[] | null>((resolve) => {
    const sock = createConnection({ path: sockPath });
    let buf = "";
    let settled = false;
    const done = (result: string[] | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* already gone */ }
      resolve(result);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    sock.setEncoding("utf8");
    sock.on("connect", () => {
      try { sock.write(JSON.stringify({ type: "list_peers" }) + "\n"); }
      catch { done(null); }
    });
    sock.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;  // wait for a full line
      const line = buf.slice(0, nl);
      try {
        const env = JSON.parse(line) as { body?: { type?: string; peers?: unknown } };
        const body = env.body;
        if (body && body.type === "list_peers_reply" && Array.isArray(body.peers)) {
          done(body.peers.filter((p): p is string => typeof p === "string"));
          return;
        }
      } catch { /* fall through */ }
      done(null);  // a line arrived but it wasn't the reply we expected
    });
    sock.on("error", () => done(null));  // ECONNREFUSED / ENOENT → mesh offline
    sock.on("close", () => done(null));
  });
}

export async function runCli(argv: string[]): Promise<void> {
  const [, , subcmd, ...cliArgs] = argv;
  if (subcmd === "devices" || subcmd === "list") {
    const peers = (await listPeers())
      .map(_inspectPeerRecord)
      .filter((peer): peer is InspectedPeerRecord => peer !== null);
    if (peers.length === 0) { console.log("[remote-pi] No peers"); }
    else {
      for (const peer of peers) {
        console.log(`• ${peer.rawHandle.slice(0, 8)} — ${peer.record.name}`);
      }
    }
  } else if (subcmd === "revoke") {
    const shortid = (cliArgs[0] ?? "").trim();
    if (!shortid) {
      console.log("Usage: revoke <shortid>");
    } else {
      const matches = (await listPeers())
        .map(_inspectPeerRecord)
        .filter((peer): peer is InspectedPeerRecord => peer !== null)
        .filter((peer) => peer.rawHandle.startsWith(shortid));
      if (matches.length === 0) console.log("No peer matching that shortid");
      else if (matches.length > 1) console.log(`Ambiguous: ${matches.map((peer) => peer.rawHandle.slice(0, 8)).join(", ")}`);
      else {
        const peer = matches[0]!;
        const { removePeer } = await import("./pairing/storage.js");
        await removePeer(peer.rawHandle);
        console.log(`Revoked: ${peer.record.name} (${peer.rawHandle.slice(0, 8)}…)`);
      }
    }
  } else if (subcmd === "set-relay") {
    const raw = (cliArgs[0] ?? "").trim();
    if (!raw) {
      console.log(`Usage: set-relay <url> (default: ${kDefaultRelayUrl})`);
    } else if (isWebSocketScheme(raw)) {
      console.log(`Use http:// or https://. The extension converts to WebSocket automatically.`);
    } else if (!isValidRelayUrl(raw)) {
      console.log(`Invalid URL: ${raw}. Must start with http:// or https://`);
    } else {
      saveConfig({ relay: raw });
      console.log(`Relay set to ${raw}`);
    }
  } else if (subcmd === "set-advertise") {
    const raw = (cliArgs[0] ?? "").trim();
    if (!raw) {
      saveConfig({ advertise: undefined });
      console.log("Advertised address cleared — the pairing QR falls back to this machine's LAN address");
    } else if (isWebSocketScheme(raw)) {
      console.log(`Use http:// or https://. The extension converts to WebSocket automatically.`);
    } else if (!isValidRelayUrl(raw)) {
      console.log(`Invalid URL: ${raw}. Must start with http:// or https://`);
    } else {
      saveConfig({ advertise: raw });
      console.log(`Pairing QR will advertise ${raw}`);
    }
  } else if (subcmd === "create") {
    // Standalone: `remote-pi create <cwd> [--name "X"]`. The shell already
    // split the args and stripped the outer quotes, so an arg like
    // `Tmp Agent` arrives as a single element with embedded space. Re-add
    // quotes around any arg containing whitespace so the regex-based
    // parser (shared with the slash-command path) sees the same shape
    // as it would from a Pi interactive prompt.
    const joined = cliArgs.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ");
    await cmdCreate(joined, {
      ui: { notify: (msg: string) => console.log(msg) } as unknown as ExtensionContext["ui"],
    });
  } else if (subcmd === "remove") {
    const id = (cliArgs[0] ?? "").trim();
    await cmdRemove(id, {
      ui: { notify: (msg: string) => console.log(msg) } as unknown as ExtensionContext["ui"],
    });
  } else if (subcmd === "daemons") {
    // Mirror the slash handler: ask the supervisor when reachable,
    // fall back to registry-only when not.
    const stubCtx = { ui: { notify: (msg: string) => console.log(msg) } as unknown as ExtensionContext["ui"] };
    await cmdDaemonsList(stubCtx);
  } else if (subcmd === "daemon") {
    // `remote-pi daemon <op> [args]`. Reuse the fleet-ops handlers — they
    // already accept a minimal ctx with `notify`.
    const op = cliArgs[0] ?? "";
    const rest = cliArgs.slice(1).map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ");
    const stubCtx = { ui: { notify: (msg: string) => console.log(msg) } as unknown as ExtensionContext["ui"] };
    if      (op === "start")   { await cmdDaemonStart(stubCtx, cliArgs[1]); }
    else if (op === "stop")    { await cmdDaemonStop(stubCtx, cliArgs[1]); }
    else if (op === "restart") { await cmdDaemonRestart(stubCtx, cliArgs[1]); }
    else if (op === "status")  {
      // Plan/173 — a status that did not get an answer is a failure for every
      // caller that gates on the exit code (the phone's health probes).
      if (!(await cmdDaemonStatus(stubCtx))) process.exitCode = 1;
    }
    else if (op === "send")    { await cmdDaemonSend(rest, stubCtx); }
    else {
      console.log("Usage: remote-pi daemon <start|stop|restart [<id>]|status|send <id> \"<text>\">");
    }
  } else if (subcmd === "doctor") {
    // Plan/159 — one-command pre-flight over registry, supervisor, relay,
    // pi binary and pi settings. Non-zero exit on any failing check so
    // scripts/watchdogs can gate on it.
    const { runDoctor, printDoctor } = await import("./doctor.js");
    const result = await runDoctor();
    const code = printDoctor(result, (line) => console.log(line));
    if (code !== 0) process.exitCode = code;
  } else if (subcmd === "cron") {
    // `remote-pi cron <op> [args]`. Re-quote args with spaces so the shared
    // parser sees the same shape as a Pi slash prompt.
    const joined = cliArgs.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ");
    const stubCtx = { ui: { notify: (msg: string) => console.log(msg) } as unknown as ExtensionContext["ui"] };
    await cmdCron(joined, stubCtx);
  } else if (subcmd === "peers") {
    // Read-only roster of the local + cross-PC mesh. Unlike `devices` (which
    // reads paired phones from peers.json), the mesh roster lives only in the
    // running broker's memory, so we probe the UDS broker. The probe never
    // registers as a peer — it leaves no trace on the mesh (see
    // Broker._tryObserverProbe). Null = no broker reachable on this machine.
    const peers = await probeListPeers(sessionSockPath(LOCAL_SESSION_NAME));
    if (peers === null) {
      console.log("[remote-pi] Mesh offline — no agent is running on this machine.");
    } else {
      console.log(`[remote-pi] peers:\n${formatPeerInventory(peers)}`);
    }
  } else if (subcmd === "claude") {
    await _cmdClaudeCli(cliArgs);
  } else if (subcmd === "agy") {
    await _cmdAgyCli(cliArgs);
  } else if (subcmd === "phone-setup") {
    // Plan/173 — Android/Termux host in one command: checks, install, start,
    // pairing link. Exit code tells scripts whether the phone is ready.
    const { parsePhoneSetupArgs, runPhoneSetup, defaultPhoneSetupDeps } = await import("./commands/phone_setup.js");
    const parsed = parsePhoneSetupArgs(cliArgs);
    if (parsed.error) {
      console.log(`[remote-pi] ${parsed.error}`);
      console.log("Usage: remote-pi phone-setup [--relay <http://pc-ip:3000>] [--ttl <seconds>] [--yes]");
      process.exitCode = 1;
    } else {
      process.exitCode = await runPhoneSetup(parsed.options, defaultPhoneSetupDeps(parsed.options, (l) => console.log(l)));
    }
  } else if (subcmd === "guard") {
    // Plan/173 — normally intercepted by the thin entry BEFORE this runtime
    // loads (the guard must not depend on it); kept here so `runCli` stays
    // the complete CLI surface for callers that already hold the runtime.
    const { runGuardCli } = await import("./daemon/guard.js");
    process.exitCode = await runGuardCli(argv);
  } else if (subcmd === "install") {
    // CLI mode = user installed via `npm install -g remote-pi`, so the
    // `remote-pi` / `pi-supervisord` bins are already on $PATH via npm's
    // global prefix. Explicit `linkCli: false` so we never stomp those
    // with symlinks pointing at a parallel Pi-extension install.
    const stubCtx = { ui: { notify: (msg: string) => console.log(msg) } as unknown as ExtensionContext["ui"] };
    // Propagate failure as a non-zero exit so callers (Cockpit / CI) detect it
    // — installService throws on a failed schtasks/launchctl/systemctl step.
    if (!cmdInstall(stubCtx, { linkCli: false })) process.exit(1);
  } else if (subcmd === "uninstall") {
    const stubCtx = { ui: { notify: (msg: string) => console.log(msg) } as unknown as ExtensionContext["ui"] };
    // `linkCli: true` even from the CLI: unlinking is ALWAYS safe and must run
    // regardless of how install ran. `unlinkCliBinaries` only removes OUR
    // reserved symlinks (`remote-pi` / `pi-supervisord`) under `~/.local/bin`;
    // npm-global bins live in a different prefix and are never touched. So a
    // user who installed via the TUI (`/remote-pi install`, which links) and
    // uninstalls from a shell still gets the links cleaned up — the asymmetry
    // that left an orphaned `~/.local/bin/remote-pi` behind.
    cmdUninstall(stubCtx, { linkCli: true });
  } else if (subcmd === "restart-supervisor") {
    // PR #126 (F4) — the restart is verified: the supervisor's pid is read
    // before and after, a service that does not own the running instance is
    // not reported as success, and the exit code says what really happened.
    const { restartSupervisor, defaultRestartDeps } = await import("./daemon/restart.js");
    const result = await restartSupervisor(defaultRestartDeps());
    // Progress lines went to stdout; the verdict is printed exactly once —
    // stdout and exit 0 when a new supervisor answered, stderr and a non-zero
    // exit otherwise (the Cockpit reads the exit code). A service command that
    // failed with a code of its own hands that code on, as the bare command
    // always did (schtasks has codes of its own).
    if (result.ok) console.log(`[remote-pi] ${result.message}`);
    else {
      console.error(`[remote-pi] ${result.message}`);
      process.exitCode = result.exitCode;
    }
  } else {
    console.log([
      "Usage: remote-pi <command>",
      "",
      "Daemon registry:",
      "  create <cwd> [--name \"Name\"]   Register a folder as a daemon",
      "  remove <id>                     Unregister a daemon",
      "  daemons                         List registered daemons",
      "  doctor                          Diagnose registry, supervisor, relay, pi binary, settings",
      "",
      "Fleet control:",
      "  daemon start [<id>]             Start all daemons, or one by id",
      "  daemon stop [<id>]              Stop all daemons, or one by id",
      "  daemon restart [<id>]           Restart all daemons, or one by id",
      "  daemon status                   Show pid / uptime / restarts",
      "  daemon send <id> \"<text>\"       Send a prompt to a daemon",
      "  cron add <id> \"<expr>\" \"<txt>\"  Schedule a recurring prompt (≥60s; --tz, --wake)",
      "  cron list|run|remove|log        Manage scheduled prompts (needs the supervisor)",
      "",
      "Service:",
      "  install                         Install pi-supervisord as a system service",
      "  uninstall                       Remove the system service",
      "  restart-supervisor              Restart the pi-supervisord process",
      "  guard run|start|status|stop|once  Keep the supervisor alive on Termux (Android)",
      "  phone-setup                     Android/Termux: checks, install, start, pairing link",
      "",
      "Devices:",
      "  devices                         List paired phones (peers.json)",
      "  revoke <shortid>                Revoke a paired device",
      "",
      "Config:",
      "  set-relay <url>                 Set the relay URL this machine connects to",
      "  set-advertise [<url>]           Set the address the pairing QR advertises",
      "                                  (e.g. a Tailscale IP); empty clears it",
      "",
      "Agent mesh:",
      "  peers                           List agents on the local + cross-PC mesh",
      "  claude [cwd]                    Start Claude Code connected to the agent mesh",
      "  agy [cwd]                       Start Antigravity (agy) connected to the agent mesh",
    ].join("\n"));
  }
}

// ── `remote-pi claude` — launch Claude Code connected to the mesh ─────────────

/**
 * Resolve the packaged agent-network skill path
 * (`<pkgRoot>/skills/agent-network/SKILL.md`). Single source of truth shared
 * by both runtimes: Pi discovers it via `resources_discover`, and the Claude
 * launcher injects it as a system prompt (see `_cmdClaudeCli`). Returns null
 * if the file is missing (e.g. running before `pnpm build`).
 */
function _agentNetworkSkillPath(): string | null {
  const here = fileURLToPath(import.meta.url);            // dist/index.js (or src/index.ts via tsx)
  const pkgRoot = dirname(dirname(here));                 // package root (dist → ..; src → ..)
  const skill = join(pkgRoot, "skills", "agent-network", "SKILL.md");
  return existsSync(skill) ? skill : null;
}

async function _ensureCliLocalConfig(targetCwd: string, requireTty = false): Promise<void> {
  if (localConfigExists(targetCwd)) return;
  if (requireTty && !process.stdin.isTTY) return;

  const suggested = defaultAgentName(targetCwd);
  process.stdout.write(`\n[remote-pi] No config found for ${targetCwd}\n`);
  process.stdout.write("Let's set up this agent.\n\n");

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const agentName: string = await new Promise((res) =>
    rl.question(`Agent name [${suggested}]: `, (ans) => { rl.close(); res(ans.trim() || suggested); }),
  );

  saveLocalConfig(targetCwd, { agent_name: agentName, auto_start_relay: true });
  process.stdout.write(`[remote-pi] Config saved: agent="${agentName}"\n\n`);
}

async function _cmdClaudeCli(args: string[]): Promise<void> {
  // Contract: `remote-pi claude [cwd] [claude-flags...]`. The optional cwd is
  // ONLY the leading positional (first token, not a flag); everything after it
  // is forwarded verbatim to the `claude` binary (e.g. `--resume`, `-c`,
  // `-p "prompt"`). Restricting cwd to the leading token avoids mistaking a
  // flag's value (e.g. the id in `--resume <id>`) for the cwd.
  const hasCwdArg = args.length > 0 && !args[0]!.startsWith("-");
  const targetCwd = hasCwdArg ? args[0]! : process.cwd();
  const passthroughArgs = hasCwdArg ? args.slice(1) : args;

  // Wizard when no local config exists
  await _ensureCliLocalConfig(targetCwd);

  // Resolve mesh server script path (dist/mcp/mesh_server.js)
  const here = fileURLToPath(import.meta.url);
  const distRoot = dirname(here);
  const meshServerPath = resolve(distRoot, "mcp/mesh_server.js");

  if (!existsSync(meshServerPath)) {
    console.log(`[remote-pi] mesh server not found at ${meshServerPath}. Run pnpm build first.`);
    process.exit(1);
  }

  const absCwd = resolve(targetCwd);
  const SERVER_NAME = "remote-pi-mesh";

  // The mesh MCP must be visible ONLY inside a `remote-pi claude` session — a
  // plain `claude` in the same repo must NOT inherit it (otherwise every
  // ordinary session silently joins the mesh as a stray agent).
  //
  // Older builds registered the server with `claude mcp add -s local`. That
  // scope lives in `~/.claude.json` keyed by the **git repo root** and is
  // inherited by EVERY claude session under that root — which is exactly the
  // leak we're closing. So we no longer write any persistent scope; we load
  // the server through an ephemeral `--mcp-config <tmpfile>` passed on the
  // launch command line (see below). That config is session-only: it is never
  // recorded in any scope `claude mcp list` enumerates, so a normal `claude`
  // sees nothing.
  //
  // Migration: best-effort scrub of the stale `-s local` entry that prior
  // versions left behind (and that is the source of the inherited-mesh bug).
  // Idempotent — a no-op (non-zero, ignored) when the entry is already gone.
  spawnSync("claude", ["mcp", "remove", SERVER_NAME, "-s", "local"], {
    cwd: absCwd, stdio: "ignore", shell: false,
  });

  // Ephemeral MCP config consumed by `--mcp-config` below. We do NOT bake a
  // `cwd` into it: the server resolves its folder from its own `process.cwd()`,
  // which Claude sets to the directory the session was launched in (verified
  // empirically — NOT the git root, NOT CLAUDE_PROJECT_DIR). We spawn claude
  // with `cwd: absCwd`, the MCP child inherits it, so the server self-identifies
  // as the right agent without leaking that path to any other session.
  // Unique per pid so concurrent `remote-pi claude` launches don't collide.
  const mcpConfigPath = join(tmpdir(), `remote-pi-mesh-mcp-${process.pid}.json`);
  writeFileSync(mcpConfigPath, JSON.stringify({
    mcpServers: {
      [SERVER_NAME]: {
        command: process.execPath,
        args: [meshServerPath],
        env: { REMOTE_PI_MCP_HOST: "claude" },
      },
    },
  }));

  // Inject the agent-network protocol as a system prompt instead of deploying a
  // skill file into ~/.claude. Anyone running `remote-pi claude` is here to use
  // the mesh, so load the protocol unconditionally — no lazy skill gating, no
  // global skills-dir pollution, and the packaged file is the single source of
  // truth shared with the Pi runtime. Skipped only if the file is missing.
  const skillPath = _agentNetworkSkillPath();

  // Launch flags:
  //   --mcp-config <tmpfile>                       — load the mesh server for
  //       THIS session only (never a persistent scope). We intentionally omit
  //       `--strict-mcp-config` so the user's own persistent MCP servers stay
  //       available alongside the mesh.
  //   --dangerously-load-development-channels TAG  — enable claude/channel push
  //       for our local (non-allowlisted) server, so incoming mesh messages
  //       wake Claude instead of waiting for a get_messages poll. Entries must
  //       be tagged: `server:<name>` for a manually configured MCP server
  //       (`plugin:<name>@<marketplace>` is the plugin form). Shows a one-time
  //       confirmation dialog at startup. Works against the `--mcp-config`
  //       server in current Claude Code; if a build ever fails to match it, the
  //       per-turn `get_messages` poll (mandated by the mesh protocol) still
  //       delivers — we lose the wake, not the messages.
  //   --dangerously-skip-permissions               — auto-approve tool calls
  //   --append-system-prompt-file=<skill>           — load the mesh protocol
  // `--append-system-prompt-file` uses the glued `--flag=value` form (a SINGLE
  // argv token) on purpose: tools that restore a session by capturing and
  // replaying the live process's argv (e.g. cmux) drop the TRAILING token,
  // which here was the skill path — leaving a dangling `--append-system-prompt-file`
  // → `claude` aborts with "argument missing" and the session never comes back.
  // As one token, the worst case is the whole flag being dropped: claude still
  // starts (just without the injected protocol), which is recoverable instead
  // of fatal. (The other flags stay separate pairs — never last, so unaffected,
  // and we don't risk a parser that may not accept `=`.)
  // Any extra args the user passed (e.g. `--resume`, `-c`) are appended last so
  // they reach the claude binary; ours come first as sensible defaults.
  const claudeRes = (() => {
    try {
      return spawnSync("claude", [
        "--mcp-config", mcpConfigPath,
        "--dangerously-load-development-channels", `server:${SERVER_NAME}`,
        "--dangerously-skip-permissions",
        ...(skillPath ? [`--append-system-prompt-file=${skillPath}`] : []),
        ...passthroughArgs,
      ], {
        cwd: absCwd,
        stdio: "inherit",
        shell: false,
      });
    } finally {
      // Session over — drop the ephemeral config so it never lingers as a stray
      // file. spawnSync blocks until claude exits, so claude has long since read
      // it. Best-effort: ignore if already gone.
      try { unlinkSync(mcpConfigPath); } catch { /* already removed */ }
    }
  })();
  // spawnSync reports launch failures on its RESULT (ENOENT does not throw) —
  // discarding it silently reported success for a session that never started.
  _exitOnCliSpawnFailure("claude", claudeRes);
}

/**
 * Shared post-`spawnSync` validation for the `remote-pi claude` / `remote-pi
 * agy` launchers: surfaces launch errors (e.g. binary missing → ENOENT),
 * signals, and nonzero child exits instead of reporting a clean run.
 */
function _exitOnCliSpawnFailure(
  cmd: string,
  res: ReturnType<typeof spawnSync>,
): void {
  if (res.error) {
    console.error(`[remote-pi] failed to launch ${cmd}: ${res.error.message}`);
    process.exit(1);
  }
  if (res.signal) {
    console.error(`[remote-pi] ${cmd} terminated by signal ${res.signal}`);
    process.exit(1);
  }
  if (typeof res.status === "number" && res.status !== 0) {
    process.exit(res.status);
  }
}

// ── `remote-pi agy` — launch Google Antigravity (agy) connected to the mesh ──

export async function _cmdAgyCli(args: string[]): Promise<void> {
  const installOnly = args.includes("--install-plugin");
  const filteredArgs = args.filter((a) => a !== "--install-plugin");
  const hasCwdArg = filteredArgs.length > 0 && !filteredArgs[0]!.startsWith("-");
  const targetCwd = hasCwdArg ? filteredArgs[0]! : process.cwd();
  const passthroughArgs = hasCwdArg ? filteredArgs.slice(1) : filteredArgs;

  const here = fileURLToPath(import.meta.url);
  const distRoot = dirname(here);
  const pkgRoot = dirname(distRoot);
  const meshServerPath = resolve(pkgRoot, "dist", "mcp", "mesh_server.js");

  if (!existsSync(meshServerPath)) {
    console.log(`[remote-pi] mesh server not found at ${meshServerPath}. Run pnpm build first.`);
    process.exit(1);
  }

  const { ensureAgyMeshPluginInstalled, ensureAgyWorkspaceTrusted } = await import("./session/agy_plugin.js");
  let installed: InstalledAgyPluginPaths;
  try {
    installed = ensureAgyMeshPluginInstalled({
      packageRoot: pkgRoot,
      meshServerPath,
    });
  } catch (err) {
    // ensureAgyMeshPluginInstalled refuses to overwrite an MCP config it could
    // not read; surface that instead of crashing with a bare stack trace.
    console.error(`[remote-pi] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  if (installOnly) {
    console.log(`[remote-pi] Antigravity mesh plugin installed at ${installed.pluginDir}`);
    return;
  }

  await _ensureCliLocalConfig(targetCwd, true);

  const absCwd = resolve(targetCwd);
  try {
    ensureAgyWorkspaceTrusted(absCwd);
  } catch { /* best-effort */ }
  // The bare name lets the shell resolve whichever form the installer put on
  // PATH: `agy.exe` for the native installer, `agy.cmd` for an npm shim.
  // Asking for `agy.cmd` by name (until plan/173 A2) missed the plain `.exe`,
  // so `remote-pi agy` failed on a native install.
  const agyCmd = "agy";

  // `agy.cmd` needs shell:true on Windows, but Node joins shell arguments with
  // bare spaces before handing them to cmd.exe — re-quote each already-tokenized
  // argument so a prompt like `explain A & B` reaches agy whole instead of being
  // re-split at `&` (the remainder would run as a separate shell command).
  const needsCmdShell = process.platform === "win32";
  const agyArgs = needsCmdShell ? quoteWindowsShellArgs(passthroughArgs) : passthroughArgs;

  const res = spawnSync(agyCmd, agyArgs, {
    cwd: absCwd,
    stdio: "inherit",
    shell: needsCmdShell,
    env: {
      ...process.env,
      REMOTE_PI_MCP_HOST: "agy",
      REMOTE_PI_MCP_CWD: absCwd,
      REMOTE_PI_MCP_NAME: process.env["REMOTE_PI_MCP_NAME"] ?? "agy",
      REMOTE_PI_MCP_AUTO_JOIN: "1",
    },
  });
  // Discarding this result made `remote-pi agy` report success even when agy
  // was missing (ENOENT is returned, not thrown) or exited nonzero.
  _exitOnCliSpawnFailure(agyCmd, res);
}

// Plan/143 — the thin entry no longer seeds the global-pairings cache at
// factory time (that would load the heavy pairing/storage chain eagerly).
// The cache feeds the footer dots, which only render once a session/relay UI
// exists — and that UI only ever comes up via this runtime. Seeding it here,
// at runtime load, preserves the observable timing without the eager import.
// Idempotent; a later seed from the entry (never) or a re-load (module cache)
// is a no-op.
_refreshPairingsCache();
