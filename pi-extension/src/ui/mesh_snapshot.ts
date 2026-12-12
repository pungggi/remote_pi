/**
 * Plan/180 — pure snapshot builder, statusline summary formatter, and plain-text
 * fallback renderer for the Mesh & Headless Inspector.
 *
 * Pure module (no SDK/TUI runtime imports) so it can be unit-tested thoroughly
 * and imported safely by both `ui/footer.ts` / `main.ts` and `ui/mesh_dialog.ts`.
 */

import { basename } from "node:path";
import type { PeerInfo, PeerKind } from "../session/broker.js";
import type { DaemonInfo } from "../daemon/control_protocol.js";
import type { DelegationRecord, DelegationSource } from "../session/delegations.js";
import type { PendingHeadlessSpawn } from "../extension-state.js";

export type MeshNodeStatus =
  | "busy"
  | "idle"
  | "starting"
  | "crashed"
  | "dead"
  | "online"
  | "stopped";

export interface CurrentSessionView {
  address: string | null;
  name: string | null;
  cwd: string;
  role: "leader" | "follower" | "offline";
  model: string | null;
  provider: string | null;
  busy: boolean;
  relayState: "off" | "waiting" | "paired";
  relayUrl: string | null;
  attachedOwners: number;
  sessionName: string | null;
  isDaemon: boolean;
}

export interface MeshNodeView {
  key: string;
  address: string | null;
  name: string;
  cwd: string;
  scope: "local" | "remote";
  pc?: string;
  kind: PeerKind;
  status: MeshNodeStatus;
  isSelf: boolean;
  model?: string;
  daemonId?: string;
  transient?: boolean;
  pid?: number;
  uptimeS?: number;
  restartCount?: number;
  deadSince?: string;
  canShutdown: boolean;
  shutdownAction?: "peer_control" | "supervisor_stop";
}

export type DelegationEffectiveStatus =
  | "sending"
  | "running"
  | "delivered"
  | "completed"
  | "error";

export interface DelegationView {
  id: string;
  to: string;
  targetName: string;
  targetKind?: PeerKind;
  summary: string;
  status: DelegationEffectiveStatus;
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  elapsedMs: number;
  replySummary?: string;
  replyCount: number;
  error?: string;
  source: DelegationSource;
}

export interface HeadlessStatusSummary {
  headlessTotal: number;
  headlessBusy: number;
  headlessStarting: number;
  headlessIdle: number;
  headlessError: number;
  deviceError: number;
  delegActive: number;
  delegError: number;
}

export interface HeadlessFooterBadge {
  text: string;
  tone: "error" | "warning" | "accent";
}

export interface MeshSnapshot {
  capturedAt: number;
  session: CurrentSessionView;
  supervisorOnline: boolean | null;
  nodes: MeshNodeView[];
  delegations: DelegationView[];
  summary: HeadlessStatusSummary;
}

export interface MeshSnapshotInput {
  now?: number;
  platform?: NodeJS.Platform;
  session: CurrentSessionView;
  peers: readonly PeerInfo[];
  daemons: readonly DaemonInfo[];
  supervisorOnline: boolean | null;
  pendingSpawns?: ReadonlyMap<string, PendingHeadlessSpawn>;
  delegations: readonly DelegationRecord[];
}

const PENDING_SPAWN_TTL_MS = 30_000;

/** Normalizes a filesystem path for cross-source matching (broker vs supervisor). */
export function normalizeMatchPath(rawPath: string, platform: NodeJS.Platform = process.platform): string {
  if (!rawPath) return "";
  let p = rawPath.replace(/\\/g, "/");
  // Trim trailing slashes while keeping root ("/" or "C:/").
  while (p.length > 1 && p.endsWith("/") && !/^[A-Za-z]:\/$/.test(p)) {
    p = p.slice(0, -1);
  }
  return platform === "win32" ? p.toLowerCase() : p;
}

/** Extracts a readable short name from a canonical mesh address (`[pc:]<cwd>@<name>`). */
export function shortPeerName(address: string): string {
  const at = address.lastIndexOf("@");
  if (at >= 0 && at < address.length - 1) return address.slice(at + 1);
  return address;
}

/** Formats milliseconds into a compact human duration (`12s`, `3m 14s`, `2h 05m`). */
export function formatDurationShort(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 60) {
    return sec === 0 ? `${totalMin}m` : `${totalMin}m ${String(sec).padStart(2, "0")}s`;
  }
  const hrs = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  return min === 0 ? `${hrs}h` : `${hrs}h ${String(min).padStart(2, "0")}m`;
}

function daemonKind(d: DaemonInfo): PeerKind {
  if (d.id === "device") return "device";
  if (d.transient === true) return "headless";
  return "daemon";
}

function daemonDisplayName(d: DaemonInfo): string {
  if (d.agent_name && d.agent_name.trim()) return d.agent_name.trim();
  if (d.name && d.name !== "transient") return d.name;
  const base = basename(d.cwd.replace(/[\\/]+$/, ""));
  return base || d.id;
}

function statusFromDaemonAndPeer(d: DaemonInfo, peer?: PeerInfo): MeshNodeStatus {
  if (d.dead_since) return "dead";
  if (d.state === "crashed") return "crashed";
  if (d.state === "starting") return "starting";
  if (d.state === "stopped") return "stopped";
  if (peer?.busy === true || d.busy === true) return "busy";
  if (peer?.busy === false || d.busy === false) return "idle";
  return "online";
}

function statusFromPeer(peer: PeerInfo): MeshNodeStatus {
  if (peer.busy === true) return "busy";
  if (peer.busy === false) return "idle";
  return "online";
}

function canMatchPeerToDaemon(peer: PeerInfo, d: DaemonInfo, platform: NodeJS.Platform): boolean {
  if (peer.pc) return false;
  // Never misattribute an explicitly interactive or MCP peer sharing a folder
  // to a background supervisor daemon.
  if (peer.kind === "interactive" || peer.kind === "mcp") return false;
  if (d.id === "device") {
    if (peer.kind === "device") return true;
    if (peer.name === "device" && normalizeMatchPath(peer.cwd, platform) === normalizeMatchPath(d.cwd, platform)) {
      return true;
    }
    return false;
  }
  if (!peer.cwd || !d.cwd) return false;
  return normalizeMatchPath(peer.cwd, platform) === normalizeMatchPath(d.cwd, platform);
}

function nodeSortRank(node: MeshNodeView): number {
  const isErr = node.status === "dead" || node.status === "crashed";
  if (isErr && (node.kind === "headless" || node.kind === "daemon" || node.kind === "device")) return 0;
  if (node.kind === "headless" && node.scope === "local") return 1;
  if (node.kind === "headless" && node.scope === "remote") return 2;
  if (node.kind === "daemon" && node.scope === "local") return 3;
  if (node.scope === "local" && node.kind === "interactive") return node.isSelf ? 4 : 5;
  if (node.scope === "local" && node.kind === "mcp") return 6;
  if (node.scope === "remote") return 7;
  return 8; // healthy local device daemon last
}

function statusSortRank(status: MeshNodeStatus): number {
  switch (status) {
    case "dead": return 0;
    case "crashed": return 1;
    case "busy": return 2;
    case "starting": return 3;
    case "idle": return 4;
    case "online": return 5;
    case "stopped": return 6;
  }
}

export function buildMeshSnapshot(input: MeshSnapshotInput): MeshSnapshot {
  const now = input.now ?? Date.now();
  const platform = input.platform ?? process.platform;
  const selfAddress = input.session.address;
  const nodes: MeshNodeView[] = [];
  const matchedDaemonIds = new Set<string>();
  const matchedLocalCwds = new Set<string>();
  const matchedAddresses = new Set<string>();

  // 1. Process broker peers, enriching local peers with supervisor metadata.
  for (const peer of input.peers) {
    const isRemote = Boolean(peer.pc);
    const isSelf = !isRemote && selfAddress !== null && peer.address === selfAddress;
    let matchedDaemon: DaemonInfo | undefined;
    if (!isRemote) {
      matchedDaemon = input.daemons.find(
        (d) => !matchedDaemonIds.has(d.id) && canMatchPeerToDaemon(peer, d, platform),
      );
      if (matchedDaemon) matchedDaemonIds.add(matchedDaemon.id);
    }

    const kind: PeerKind = matchedDaemon
      ? daemonKind(matchedDaemon)
      : (peer.kind ?? "interactive");
    const status: MeshNodeStatus = matchedDaemon
      ? statusFromDaemonAndPeer(matchedDaemon, peer)
      : statusFromPeer(peer);
    const model = peer.model ?? matchedDaemon?.model;
    const canShutdown = !isSelf && kind !== "device" && kind !== "mcp";

    const node: MeshNodeView = {
      key: `peer:${peer.address}`,
      address: peer.address,
      name: peer.name,
      cwd: peer.cwd || matchedDaemon?.cwd || "",
      scope: isRemote ? "remote" : "local",
      ...(peer.pc ? { pc: peer.pc } : {}),
      kind,
      status,
      isSelf,
      ...(model ? { model } : {}),
      ...(matchedDaemon ? {
        daemonId: matchedDaemon.id,
        transient: matchedDaemon.transient === true,
        ...(matchedDaemon.pid !== undefined ? { pid: matchedDaemon.pid } : {}),
        ...(matchedDaemon.uptime_s !== undefined ? { uptimeS: matchedDaemon.uptime_s } : {}),
        ...(matchedDaemon.restart_count !== undefined ? { restartCount: matchedDaemon.restart_count } : {}),
        ...(matchedDaemon.dead_since ? { deadSince: matchedDaemon.dead_since } : {}),
      } : {}),
      canShutdown,
      ...(canShutdown ? { shutdownAction: "peer_control" as const } : {}),
    };
    nodes.push(node);
    matchedAddresses.add(peer.address);
    if (!isRemote && node.cwd) matchedLocalCwds.add(normalizeMatchPath(node.cwd, platform));
  }

  // 2. Append unmatched supervisor daemons (e.g. starting / crashed transients,
  //    or running daemons that have not joined the local broker yet).
  for (const d of input.daemons) {
    if (matchedDaemonIds.has(d.id)) continue;
    const kind = daemonKind(d);
    const status = statusFromDaemonAndPeer(d);
    // Hide intentionally stopped non-transient registry entries from "Active Nodes".
    if (status === "stopped" && kind !== "headless") continue;

    const canShutdown = kind !== "device";
    const node: MeshNodeView = {
      key: `daemon:${d.id}`,
      address: null,
      name: daemonDisplayName(d),
      cwd: d.cwd,
      scope: "local",
      kind,
      status,
      isSelf: false,
      ...(d.model ? { model: d.model } : {}),
      daemonId: d.id,
      transient: d.transient === true,
      ...(d.pid !== undefined ? { pid: d.pid } : {}),
      ...(d.uptime_s !== undefined ? { uptimeS: d.uptime_s } : {}),
      ...(d.restart_count !== undefined ? { restartCount: d.restart_count } : {}),
      ...(d.dead_since ? { deadSince: d.dead_since } : {}),
      canShutdown,
      ...(canShutdown ? { shutdownAction: "supervisor_stop" as const } : {}),
    };
    nodes.push(node);
    if (d.cwd) matchedLocalCwds.add(normalizeMatchPath(d.cwd, platform));
  }

  // 3. Append locally-spawned pending headless workers that haven't appeared in
  //    either the broker or supervisor list yet (first few seconds after spawn).
  if (input.pendingSpawns) {
    for (const spawn of input.pendingSpawns.values()) {
      if (now - spawn.startedAt > PENDING_SPAWN_TTL_MS) continue;
      const normCwd = normalizeMatchPath(spawn.cwd, platform);
      if (matchedAddresses.has(spawn.address) || (normCwd && matchedLocalCwds.has(normCwd))) {
        continue;
      }
      nodes.push({
        key: `pending:${spawn.address}`,
        address: spawn.address,
        name: spawn.name,
        cwd: spawn.cwd,
        scope: "local",
        kind: "headless",
        status: "starting",
        isSelf: false,
        transient: true,
        ...(spawn.model ? { model: spawn.model } : {}),
        canShutdown: false,
      });
    }
  }

  nodes.sort((a, b) => {
    const rankDiff = nodeSortRank(a) - nodeSortRank(b);
    if (rankDiff !== 0) return rankDiff;
    const statusDiff = statusSortRank(a.status) - statusSortRank(b.status);
    if (statusDiff !== 0) return statusDiff;
    const pcDiff = (a.pc ?? "").localeCompare(b.pc ?? "");
    if (pcDiff !== 0) return pcDiff;
    return a.name.localeCompare(b.name);
  });

  // 4. Enrich delegations with live peer status (delivered + peer busy -> running).
  const nodeByAddress = new Map<string, MeshNodeView>();
  for (const n of nodes) {
    if (n.address) nodeByAddress.set(n.address, n);
  }
  const delegations: DelegationView[] = input.delegations.map((d) => {
    const target = nodeByAddress.get(d.to);
    let effective: DelegationEffectiveStatus = d.status;
    if (d.status === "delivered" && target?.status === "busy") {
      effective = "running";
    }
    const endTs = d.completedAt ?? now;
    return {
      id: d.id,
      to: d.to,
      targetName: target?.name ?? shortPeerName(d.to),
      ...(target ? { targetKind: target.kind } : {}),
      summary: d.summary,
      status: effective,
      startedAt: d.startedAt,
      updatedAt: d.updatedAt,
      ...(d.completedAt !== undefined ? { completedAt: d.completedAt } : {}),
      elapsedMs: Math.max(0, endTs - d.startedAt),
      ...(d.replySummary !== undefined ? { replySummary: d.replySummary } : {}),
      replyCount: d.replyCount,
      ...(d.error !== undefined ? { error: d.error } : {}),
      source: d.source,
    };
  });

  const summary = computeHeadlessSummary(nodes, delegations);
  return {
    capturedAt: now,
    session: input.session,
    supervisorOnline: input.supervisorOnline,
    nodes,
    delegations,
    summary,
  };
}

/**
 * Computes the footer summary from live nodes + delegations.
 *
 * Counts:
 * - All transient headless workers (`kind === "headless"`) regardless of busy/idle.
 * - Persistent project daemons (`kind === "daemon"`) when busy, starting, or errored.
 * - Built-in `device` daemon ONLY when crashed/dead (so healthy always-on
 *   infrastructure never adds constant footer noise).
 * - Active and errored outgoing delegations.
 */
export function computeHeadlessSummary(
  nodes: readonly MeshNodeView[],
  delegations: readonly DelegationView[],
): HeadlessStatusSummary {
  let headlessBusy = 0;
  let headlessStarting = 0;
  let headlessIdle = 0;
  let headlessError = 0;
  let deviceError = 0;

  for (const n of nodes) {
    if (n.kind === "device") {
      if (n.status === "crashed" || n.status === "dead") deviceError += 1;
      continue;
    }
    if (n.kind === "headless") {
      if (n.status === "crashed" || n.status === "dead") headlessError += 1;
      else if (n.status === "busy") headlessBusy += 1;
      else if (n.status === "starting") headlessStarting += 1;
      else headlessIdle += 1;
      continue;
    }
    if (n.kind === "daemon") {
      if (n.status === "crashed" || n.status === "dead") headlessError += 1;
      else if (n.status === "busy") headlessBusy += 1;
      else if (n.status === "starting") headlessStarting += 1;
    }
  }

  let delegActive = 0;
  let delegError = 0;
  for (const d of delegations) {
    if (d.status === "sending" || d.status === "delivered" || d.status === "running") {
      delegActive += 1;
    } else if (d.status === "error") {
      delegError += 1;
    }
  }

  return {
    headlessTotal: headlessBusy + headlessStarting + headlessIdle + headlessError,
    headlessBusy,
    headlessStarting,
    headlessIdle,
    headlessError,
    deviceError,
    delegActive,
    delegError,
  };
}

/**
 * Formats the concise statusline badge (`remote-pi:headless`). Returns
 * `undefined` when nothing headless or delegated requires attention.
 */
export function formatHeadlessStatus(summary: HeadlessStatusSummary): HeadlessFooterBadge | undefined {
  const segments: string[] = [];

  if (summary.headlessTotal > 0) {
    const stateParts: string[] = [];
    const distinctStates = [
      summary.headlessBusy > 0,
      summary.headlessStarting > 0,
      summary.headlessIdle > 0,
      summary.headlessError > 0,
    ].filter(Boolean).length;

    if (distinctStates === 1) {
      if (summary.headlessBusy > 0) stateParts.push("busy");
      else if (summary.headlessStarting > 0) stateParts.push("starting");
      else if (summary.headlessIdle > 0) stateParts.push("idle");
      else if (summary.headlessError > 0) stateParts.push("err");
    } else {
      if (summary.headlessBusy > 0) stateParts.push(`${summary.headlessBusy} busy`);
      if (summary.headlessStarting > 0) stateParts.push(`${summary.headlessStarting} starting`);
      if (summary.headlessIdle > 0) stateParts.push(`${summary.headlessIdle} idle`);
      if (summary.headlessError > 0) stateParts.push(`${summary.headlessError} err`);
    }
    segments.push(`🤖 ${summary.headlessTotal} headless (${stateParts.join(", ")})`);
  }

  if (summary.delegActive > 0 && summary.delegError > 0) {
    segments.push(`${summary.delegActive} deleg, ${summary.delegError} err`);
  } else if (summary.delegActive > 0) {
    segments.push(
      summary.headlessTotal > 0
        ? `${summary.delegActive} deleg`
        : `📨 ${summary.delegActive} deleg active`,
    );
  } else if (summary.delegError > 0) {
    segments.push(
      summary.headlessTotal > 0
        ? `${summary.delegError} deleg err`
        : `⚠ ${summary.delegError} deleg err`,
    );
  }

  if (summary.deviceError > 0) {
    segments.push(
      segments.length > 0 ? "⚠ device err" : "⚠ device daemon err",
    );
  }

  if (segments.length === 0) return undefined;

  const tone: HeadlessFooterBadge["tone"] =
    summary.headlessError > 0 || summary.deviceError > 0 || summary.delegError > 0
      ? "error"
      : summary.headlessBusy > 0 || summary.headlessStarting > 0 || summary.delegActive > 0
        ? "warning"
        : "accent";

  return { text: segments.join(" · "), tone };
}

/** Formats a MeshSnapshot as readable plain text for non-TUI fallback (`notify`). */
export function formatMeshTextReport(snapshot: MeshSnapshot): string {
  const s = snapshot.session;
  const lines: string[] = [];
  const modelLabel = s.model ? (s.provider ? `${s.provider}/${s.model}` : s.model) : "—";
  const relayLabel =
    s.relayState === "paired"
      ? `on (${s.attachedOwners} owner${s.attachedOwners === 1 ? "" : "s"})`
      : s.relayState === "waiting"
        ? "on (waiting)"
        : "off";
  const svLabel =
    snapshot.supervisorOnline === true
      ? "online"
      : snapshot.supervisorOnline === false
        ? "offline"
        : "unknown";

  lines.push("[remote-pi] Mesh & Headless Inspector");
  lines.push(
    `  Session: ${s.address ?? "(not joined)"} [${s.role}] · ${s.busy ? "busy" : "idle"} · model=${modelLabel} · relay=${relayLabel} · supervisor=${svLabel}`,
  );
  lines.push(`  CWD: ${s.cwd}`);

  lines.push(`  Active nodes (${snapshot.nodes.length}):`);
  if (snapshot.nodes.length === 0) {
    lines.push("    (none)");
  } else {
    for (const n of snapshot.nodes) {
      const scopeTag = n.scope === "remote" && n.pc ? `${n.pc}:` : "";
      const selfTag = n.isSelf ? " (you)" : "";
      const extra: string[] = [];
      if (n.model) extra.push(n.model);
      if (n.pid !== undefined) extra.push(`pid=${n.pid}`);
      if (n.uptimeS !== undefined) extra.push(`up=${formatDurationShort(n.uptimeS * 1000)}`);
      const extraStr = extra.length > 0 ? ` (${extra.join(", ")})` : "";
      lines.push(`    [${n.kind}] ${scopeTag}${n.name}${selfTag} — ${n.status}${extraStr}`);
    }
  }

  lines.push(`  Delegations (${snapshot.delegations.length}):`);
  if (snapshot.delegations.length === 0) {
    lines.push("    (none)");
  } else {
    for (const d of snapshot.delegations) {
      const shortId = d.id.slice(0, 8);
      const dur = formatDurationShort(d.elapsedMs);
      const errStr = d.error ? ` — ${d.error}` : "";
      lines.push(`    [${d.status}] -> ${d.targetName} (${dur}, #${shortId}): ${d.summary}${errStr}`);
    }
  }

  return lines.join("\n");
}
