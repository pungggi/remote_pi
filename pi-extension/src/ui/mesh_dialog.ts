/**
 * Plan/180 — Interactive Mesh & Headless Inspector TUI dialog.
 *
 * Loaded LAZILY from `main.ts` when `/remote-pi mesh` or `Alt+M` runs so
 * `@earendil-works/pi-tui` never enters the thin entry's static graph (plan/143).
 */

import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type KeybindingsManager,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  formatDurationShort,
  formatMeshTextReport,
  type DelegationEffectiveStatus,
  type DelegationView,
  type MeshNodeStatus,
  type MeshNodeView,
  type MeshSnapshot,
} from "./mesh_snapshot.js";
import type { PeerKind } from "../session/broker.js";

export type MeshDialogFilter = "all" | "nodes" | "headless" | "delegations";

export interface MeshDialogActionResult {
  ok: boolean;
  message: string;
}

export interface MeshDialogDeps {
  /** Returns the current live snapshot (in-memory, fast). */
  getSnapshot(): MeshSnapshot;
  /** Performs an active refresh (broker list_peers + supervisor list) and returns updated snapshot. */
  refresh(): Promise<MeshSnapshot>;
  /** Executes a confirmed shutdown for a shutdown-eligible node. */
  shutdownNode(node: MeshNodeView): Promise<MeshDialogActionResult>;
  /** Clears finished/errored delegations from the in-memory tracker. */
  clearFinishedDelegations(): number;
  /** Subscribes to live mesh/supervisor/delegation updates. Returns unsubscribe fn. */
  subscribe(listener: () => void): () => void;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
}

type ListRow =
  | { kind: "header"; section: "nodes" | "delegations"; label: string }
  | { kind: "empty"; text: string }
  | { kind: "node"; key: string; node: MeshNodeView }
  | { kind: "delegation"; key: string; delegation: DelegationView };

interface FeedbackNotice {
  tone: "info" | "success" | "warning" | "error";
  text: string;
}

const LIVE_TICK_MS = 2_000;
const MIN_BOX_WIDTH = 28;

function padRightVisible(text: string, targetWidth: number): string {
  const truncated = truncateToWidth(text, targetWidth, "…");
  const w = visibleWidth(truncated);
  return w < targetWidth ? truncated + " ".repeat(targetWidth - w) : truncated;
}

function twoColumnLine(left: string, right: string, width: number): string {
  const rightW = visibleWidth(right);
  if (rightW >= width) return truncateToWidth(right, width, "…");
  const gap = rightW > 0 ? 1 : 0;
  const maxLeft = Math.max(0, width - rightW - gap);
  const leftTrunc = truncateToWidth(left, maxLeft, "…");
  const leftW = visibleWidth(leftTrunc);
  const pad = Math.max(gap, width - leftW - rightW);
  return `${leftTrunc}${" ".repeat(pad)}${right}`;
}

function middleTruncatePath(rawPath: string, maxLen: number): string {
  if (maxLen <= 3) return rawPath.slice(0, Math.max(0, maxLen));
  if (rawPath.length <= maxLen) return rawPath;
  const keep = maxLen - 1;
  const head = Math.max(4, Math.floor(keep * 0.35));
  const tail = Math.max(4, keep - head);
  return `${rawPath.slice(0, head)}…${rawPath.slice(rawPath.length - tail)}`;
}

function formatClock(epochMs: number): string {
  const d = new Date(epochMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function peerKindBadge(kind: PeerKind, scope: "local" | "remote", pc?: string): string {
  if (scope === "remote" && pc) {
    const sub = kind === "headless" ? "🤖" : kind === "daemon" ? "⚙" : kind === "device" ? "📱" : "🌐";
    return `${sub} [${pc}]`;
  }
  switch (kind) {
    case "headless": return "🤖 [headless]";
    case "daemon": return "⚙ [daemon]";
    case "device": return "📱 [device]";
    case "mcp": return "🔌 [mcp]";
    case "interactive": return "🖥 [term]";
  }
}

function styledNodeStatus(status: MeshNodeStatus, theme: Theme): string {
  switch (status) {
    case "busy": return theme.fg("warning", "● busy");
    case "idle": return theme.fg("success", "○ idle");
    case "starting": return theme.fg("accent", "◌ start");
    case "crashed": return theme.fg("error", "✖ crash");
    case "dead": return theme.fg("error", "✖ DEAD");
    case "online": return theme.fg("muted", "● online");
    case "stopped": return theme.fg("dim", "○ stop");
  }
}

function styledDelegationStatus(status: DelegationEffectiveStatus, theme: Theme): string {
  switch (status) {
    case "sending": return theme.fg("accent", "⏳ send");
    case "running": return theme.fg("warning", "⚡ run");
    case "delivered": return theme.fg("accent", "📨 sent");
    case "completed": return theme.fg("success", "✓ done");
    case "error": return theme.fg("error", "✖ err");
  }
}

function isHeadlessLikeNode(node: MeshNodeView): boolean {
  return node.kind === "headless" || node.kind === "daemon" || node.kind === "device";
}

function hasLiveActivity(snapshot: MeshSnapshot): boolean {
  if (snapshot.delegations.some((d) => d.status === "sending" || d.status === "delivered" || d.status === "running")) {
    return true;
  }
  return snapshot.nodes.some((n) => n.status === "starting" || n.status === "busy");
}

export interface MeshInspectorComponent extends Component {
  dispose(): void;
}

/**
 * Factory for the interactive Mesh & Headless Inspector TUI component.
 * Exported separately from `openMeshInspectorDialog` for direct unit testing.
 */
export function createMeshInspectorComponent(
  deps: MeshDialogDeps,
  tui: Pick<TUI, "requestRender" | "terminal">,
  theme: Theme,
  keybindings: Pick<KeybindingsManager, "matches">,
  done: (result: undefined) => void,
): MeshInspectorComponent {
  const nowFn = deps.now ?? (() => Date.now());
  let snapshot = deps.getSnapshot();
  let filter: MeshDialogFilter = "all";
  let selectedKey: string | null = null;
  let scrollOffset = 0;
  let confirmShutdown: MeshNodeView | null = null;
  let actionBusy = false;
  let feedback: FeedbackNotice | null = null;
  let disposed = false;

  let cachedWidth: number | undefined;
  let cachedLines: string[] | undefined;

  const invalidate = (): void => {
    cachedWidth = undefined;
    cachedLines = undefined;
  };

  const requestRedraw = (): void => {
    if (disposed) return;
    invalidate();
    tui.requestRender();
  };

  const buildRows = (): ListRow[] => {
    const rows: ListRow[] = [];
    const showNodes = filter === "all" || filter === "nodes" || filter === "headless";
    const showDelegations = filter === "all" || filter === "delegations";

    if (showNodes) {
      const visibleNodes = filter === "headless"
        ? snapshot.nodes.filter(isHeadlessLikeNode)
        : snapshot.nodes;
      const localCount = visibleNodes.filter((n) => n.scope === "local").length;
      const headlessCount = visibleNodes.filter((n) => n.kind === "headless").length;
      const remoteCount = visibleNodes.filter((n) => n.scope === "remote").length;
      const title = filter === "headless"
        ? `Headless & Daemons (${visibleNodes.length})`
        : `Active Nodes (${visibleNodes.length}: ${localCount} local, ${headlessCount} headless, ${remoteCount} remote)`;
      rows.push({ kind: "header", section: "nodes", label: title });
      if (visibleNodes.length === 0) {
        rows.push({
          kind: "empty",
          text: filter === "headless"
            ? "(no headless workers or active daemons)"
            : "(no active peers on the mesh)",
        });
      } else {
        for (const node of visibleNodes) {
          rows.push({ kind: "node", key: node.key, node });
        }
      }
    }

    if (showDelegations) {
      const active = snapshot.delegations.filter(
        (d) => d.status === "sending" || d.status === "delivered" || d.status === "running",
      ).length;
      const doneCount = snapshot.delegations.filter((d) => d.status === "completed").length;
      const errCount = snapshot.delegations.filter((d) => d.status === "error").length;
      rows.push({
        kind: "header",
        section: "delegations",
        label: `Delegations (${snapshot.delegations.length}: ${active} active, ${doneCount} done, ${errCount} err)`,
      });
      if (snapshot.delegations.length === 0) {
        rows.push({ kind: "empty", text: "(no outgoing delegations recorded in this session)" });
      } else {
        for (const delegation of snapshot.delegations) {
          rows.push({ kind: "delegation", key: `deleg:${delegation.id}`, delegation });
        }
      }
    }
    return rows;
  };

  const selectableIndices = (rows: ListRow[]): number[] => {
    const out: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      if (rows[i]!.kind === "node" || rows[i]!.kind === "delegation") out.push(i);
    }
    return out;
  };

  const resolveSelectedRowIndex = (rows: ListRow[]): number => {
    const selectable = selectableIndices(rows);
    if (selectable.length === 0) {
      selectedKey = null;
      return -1;
    }
    if (selectedKey !== null) {
      const exact = selectable.find((idx) => {
        const r = rows[idx]!;
        return (r.kind === "node" || r.kind === "delegation") && r.key === selectedKey;
      });
      if (exact !== undefined) return exact;
    }
    const firstIdx = selectable[0]!;
    const firstRow = rows[firstIdx]!;
    if (firstRow.kind === "node" || firstRow.kind === "delegation") selectedKey = firstRow.key;
    return firstIdx;
  };

  const moveSelection = (delta: number): void => {
    const rows = buildRows();
    const selectable = selectableIndices(rows);
    if (selectable.length === 0) return;
    const currentRowIdx = resolveSelectedRowIndex(rows);
    const currentPos = Math.max(0, selectable.indexOf(currentRowIdx));
    const nextPos = Math.max(0, Math.min(selectable.length - 1, currentPos + delta));
    const nextRow = rows[selectable[nextPos]!]!;
    if (nextRow.kind === "node" || nextRow.kind === "delegation") {
      selectedKey = nextRow.key;
    }
  };

  const jumpSection = (): void => {
    const rows = buildRows();
    const currentRowIdx = resolveSelectedRowIndex(rows);
    const currentRow = currentRowIdx >= 0 ? rows[currentRowIdx] : undefined;
    const targetKind = currentRow?.kind === "node" ? "delegation" : "node";
    const found = rows.find((r) => r.kind === targetKind);
    if (found && (found.kind === "node" || found.kind === "delegation")) {
      selectedKey = found.key;
      return;
    }
    // When filtered to a single section, Tab cycles the filter tabs.
    const order: MeshDialogFilter[] = ["all", "nodes", "headless", "delegations"];
    filter = order[(order.indexOf(filter) + 1) % order.length]!;
    scrollOffset = 0;
  };

  const triggerRefresh = (silent = false): void => {
    if (actionBusy || disposed) return;
    actionBusy = true;
    if (!silent) {
      feedback = { tone: "info", text: "Refreshing mesh & supervisor…" };
      requestRedraw();
    }
    void deps.refresh()
      .then((fresh) => {
        if (disposed) return;
        snapshot = fresh;
        actionBusy = false;
        if (!silent) {
          feedback = { tone: "success", text: `Refreshed at ${formatClock(nowFn())}` };
        }
        requestRedraw();
      })
      .catch((err) => {
        if (disposed) return;
        actionBusy = false;
        feedback = { tone: "error", text: `Refresh failed: ${err instanceof Error ? err.message : String(err)}` };
        requestRedraw();
      });
  };

  const executeShutdown = (node: MeshNodeView): void => {
    if (actionBusy || disposed) return;
    actionBusy = true;
    confirmShutdown = null;
    feedback = { tone: "warning", text: `Shutting down "${node.name}"…` };
    requestRedraw();
    void deps.shutdownNode(node)
      .then(async (res) => {
        if (disposed) return;
        feedback = {
          tone: res.ok ? "success" : "error",
          text: res.message,
        };
        try {
          snapshot = await deps.refresh();
        } catch { /* keep last snapshot */ }
        if (disposed) return;
        actionBusy = false;
        requestRedraw();
      })
      .catch((err) => {
        if (disposed) return;
        actionBusy = false;
        feedback = {
          tone: "error",
          text: `Shutdown failed: ${err instanceof Error ? err.message : String(err)}`,
        };
        requestRedraw();
      });
  };

  // Subscribe to live push updates while open.
  const unsub = deps.subscribe(() => {
    if (disposed) return;
    snapshot = deps.getSnapshot();
    requestRedraw();
  });

  // Gentle local elapsed-time tick while dialog is open & active items exist.
  const tickTimer = setInterval(() => {
    if (disposed) return;
    if (hasLiveActivity(snapshot)) {
      snapshot = deps.getSnapshot();
      requestRedraw();
    }
  }, LIVE_TICK_MS);
  tickTimer.unref?.();

  // Trigger an initial active refresh so supervisor/broker info is fresh on open.
  triggerRefresh(true);

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearInterval(tickTimer);
    unsub();
  };

  const renderBox = (width: number): string[] => {
    const safeWidth = Math.max(MIN_BOX_WIDTH, width);
    const innerWidth = safeWidth - 4; // "│ " + content + " │"
    const border = (s: string) => theme.fg("borderAccent", s);
    const topBar = border(`╭${"─".repeat(safeWidth - 2)}╮`);
    const midBar = border(`├${"─".repeat(safeWidth - 2)}┤`);
    const botBar = border(`╰${"─".repeat(safeWidth - 2)}╯`);
    const row = (content: string): string =>
      `${border("│")} ${padRightVisible(content, innerWidth)} ${border("│")}`;

    const out: string[] = [];
    out.push(topBar);

    // 1. Header
    const svStatus = snapshot.supervisorOnline === true
      ? theme.fg("success", "supervisor: on")
      : snapshot.supervisorOnline === false
        ? theme.fg("muted", "supervisor: off")
        : theme.fg("dim", "supervisor: ?");
    const rightHeader = `${svStatus} ${theme.fg("dim", `· ${formatClock(snapshot.capturedAt)}`)}`;
    const leftHeader = theme.bold(theme.fg("accent", "📡 Remote Pi — Mesh & Headless"));
    out.push(row(twoColumnLine(leftHeader, rightHeader, innerWidth)));

    // 2. Current session summary (2 compact lines)
    out.push(midBar);
    const s = snapshot.session;
    const roleBadge = s.role === "leader"
      ? theme.fg("accent", "[leader]")
      : s.role === "follower"
        ? theme.fg("muted", "[follower]")
        : theme.fg("dim", "[offline]");
    const selfState = s.busy ? theme.fg("warning", "● busy") : theme.fg("success", "○ idle");
    const relayBadge = s.relayState === "paired"
      ? theme.fg("success", `🟢 relay (${s.attachedOwners})`)
      : s.relayState === "waiting"
        ? theme.fg("warning", "🟡 relay")
        : theme.fg("dim", "⚪ relay off");
    const sessionIdent = s.address
      ? theme.bold(s.name ?? s.address)
      : theme.fg("dim", "(not joined — run /remote-pi)");
    const sessionLine1Left = `${theme.fg("muted", "Session:")} ${sessionIdent} ${roleBadge} ${selfState}`;
    out.push(row(twoColumnLine(sessionLine1Left, relayBadge, innerWidth)));

    const modelText = s.model
      ? (s.provider ? `${s.provider}/${s.model}` : s.model)
      : "—";
    const cwdBudget = Math.max(12, innerWidth - Math.min(36, modelText.length) - 18);
    const sessionLine2 =
      `${theme.fg("muted", "Model:")} ${theme.fg("text", truncateToWidth(modelText, 34, "…"))}  ` +
      `${theme.fg("muted", "CWD:")} ${theme.fg("dim", middleTruncatePath(s.cwd, cwdBudget))}`;
    out.push(row(sessionLine2));

    // 3. Filter tabs bar
    out.push(midBar);
    const headlessNodeCount = snapshot.nodes.filter(isHeadlessLikeNode).length;
    const tab = (id: MeshDialogFilter, num: string, label: string): string => {
      const text = `[${num}] ${label}`;
      return filter === id ? theme.bold(theme.fg("accent", text)) : theme.fg("dim", text);
    };
    const tabsLine = [
      tab("all", "1", "All"),
      tab("nodes", "2", `Nodes (${snapshot.nodes.length})`),
      tab("headless", "3", `Headless (${headlessNodeCount})`),
      tab("delegations", "4", `Delegations (${snapshot.delegations.length})`),
    ].join("   ");
    out.push(row(tabsLine));
    out.push(midBar);

    // 4. Scrollable list viewport
    const rows = buildRows();
    const selRowIdx = resolveSelectedRowIndex(rows);
    const termRows = tui.terminal?.rows ?? 32;
    // Reserve chrome rows: top/header/session(3)/tabs(2)/detail(4)/banner(1)/footer(2) + margin
    const maxViewport = Math.max(5, Math.min(18, termRows - 17));
    if (selRowIdx >= 0) {
      if (selRowIdx < scrollOffset) scrollOffset = selRowIdx;
      else if (selRowIdx >= scrollOffset + maxViewport) scrollOffset = selRowIdx - maxViewport + 1;
      // Include the section header directly above the selected item when scrolling up.
      if (selRowIdx > 0 && rows[selRowIdx - 1]!.kind === "header" && scrollOffset === selRowIdx) {
        scrollOffset = selRowIdx - 1;
      }
    }
    const maxScroll = Math.max(0, rows.length - maxViewport);
    scrollOffset = Math.max(0, Math.min(scrollOffset, maxScroll));
    const visibleRows = rows.slice(scrollOffset, scrollOffset + maxViewport);

    for (let i = 0; i < visibleRows.length; i++) {
      const absIdx = scrollOffset + i;
      const item = visibleRows[i]!;
      const isSelected = absIdx === selRowIdx;
      if (item.kind === "header") {
        const prefix = "── ";
        const suffix = " ";
        const label = `${prefix}${item.label}${suffix}`;
        const dashFill = Math.max(0, innerWidth - visibleWidth(label));
        out.push(row(theme.fg("muted", `${label}${"─".repeat(dashFill)}`)));
      } else if (item.kind === "empty") {
        out.push(row(theme.fg("dim", `  ${item.text}`)));
      } else if (item.kind === "node") {
        out.push(row(renderNodeRow(item.node, isSelected, innerWidth, theme)));
      } else {
        out.push(row(renderDelegationRow(item.delegation, isSelected, innerWidth, theme)));
      }
    }

    if (rows.length > maxViewport) {
      const pct = maxScroll > 0 ? Math.round((scrollOffset / maxScroll) * 100) : 100;
      out.push(row(theme.fg("dim", `  showing ${scrollOffset + 1}-${Math.min(rows.length, scrollOffset + maxViewport)} of ${rows.length} (${pct}%)`)));
    }

    // 5. Detail strip for the selected item
    out.push(midBar);
    const selectedRow = selRowIdx >= 0 ? rows[selRowIdx] : undefined;
    for (const detailLine of renderDetailStrip(selectedRow, innerWidth, theme)) {
      out.push(row(detailLine));
    }

    // 6. Optional confirmation or feedback banner
    if (confirmShutdown) {
      out.push(midBar);
      const warn = theme.bold(theme.fg(
        "warning",
        `⚠ Confirm shutdown of "${confirmShutdown.name}" (${confirmShutdown.kind})? [y] confirm · any key cancels`,
      ));
      out.push(row(warn));
    } else if (feedback) {
      out.push(midBar);
      const color = feedback.tone === "info" ? "accent" : feedback.tone;
      out.push(row(theme.fg(color, feedback.text)));
    }

    // 7. Footer keybinding bar
    out.push(midBar);
    const canShutdownSelected = selectedRow?.kind === "node" && selectedRow.node.canShutdown;
    const hasFinishedDelegations = snapshot.delegations.some(
      (d) => d.status === "completed" || d.status === "error",
    );
    const keyHint = (k: string, label: string, enabled = true): string =>
      enabled
        ? `${theme.fg("accent", k)} ${theme.fg("muted", label)}`
        : theme.fg("dim", `${k} ${label}`);
    const hints = [
      keyHint("↑/↓", "move"),
      keyHint("Tab", "section"),
      keyHint("1-4", "filter"),
      keyHint("r", "refresh", !actionBusy),
      keyHint("x", "shutdown", canShutdownSelected && !actionBusy),
      keyHint("c", "clear done", hasFinishedDelegations),
      keyHint("Esc", "close"),
    ].join(theme.fg("dim", " · "));
    out.push(row(hints));
    out.push(botBar);

    return out.map((l) => truncateToWidth(l, width));
  };

  return {
    render(width: number): string[] {
      if (cachedLines && cachedWidth === width) return cachedLines;
      cachedWidth = width;
      cachedLines = renderBox(width);
      return cachedLines;
    },
    handleInput(data: string): void {
      if (disposed) return;

      // Two-step shutdown confirmation intercepts the next keypress.
      if (confirmShutdown) {
        const target = confirmShutdown;
        if (data === "y" || data === "Y" || keybindings.matches(data, "tui.select.confirm")) {
          executeShutdown(target);
        } else {
          confirmShutdown = null;
          feedback = { tone: "info", text: "Shutdown canceled." };
          requestRedraw();
        }
        return;
      }

      if (keybindings.matches(data, "tui.select.cancel") || data === "q" || data === "Q") {
        dispose();
        done(undefined);
        return;
      }
      if (keybindings.matches(data, "tui.select.up") || data === "k") {
        moveSelection(-1);
        requestRedraw();
        return;
      }
      if (keybindings.matches(data, "tui.select.down") || data === "j") {
        moveSelection(1);
        requestRedraw();
        return;
      }
      if (keybindings.matches(data, "tui.select.pageUp")) {
        moveSelection(-5);
        requestRedraw();
        return;
      }
      if (keybindings.matches(data, "tui.select.pageDown")) {
        moveSelection(5);
        requestRedraw();
        return;
      }
      if (matchesKey(data, Key.tab)) {
        jumpSection();
        requestRedraw();
        return;
      }
      if (data === "1") { filter = "all"; scrollOffset = 0; requestRedraw(); return; }
      if (data === "2") { filter = "nodes"; scrollOffset = 0; requestRedraw(); return; }
      if (data === "3") { filter = "headless"; scrollOffset = 0; requestRedraw(); return; }
      if (data === "4") { filter = "delegations"; scrollOffset = 0; requestRedraw(); return; }

      if (data === "r" || data === "R") {
        triggerRefresh(false);
        return;
      }

      if (data === "c" || data === "C") {
        const removed = deps.clearFinishedDelegations();
        snapshot = deps.getSnapshot();
        feedback = removed > 0
          ? { tone: "success", text: `Cleared ${removed} finished delegation${removed === 1 ? "" : "s"}.` }
          : { tone: "info", text: "No finished delegations to clear." };
        requestRedraw();
        return;
      }

      if (data === "x" || data === "X") {
        if (actionBusy) return;
        const rows = buildRows();
        const selIdx = resolveSelectedRowIndex(rows);
        const sel = selIdx >= 0 ? rows[selIdx] : undefined;
        if (!sel || sel.kind !== "node") {
          feedback = { tone: "warning", text: "Select an active worker or peer node to shut down." };
          requestRedraw();
          return;
        }
        if (!sel.node.canShutdown) {
          const reason = sel.node.isSelf
            ? "Cannot shut down your own session from here."
            : sel.node.kind === "device"
              ? "System device daemon cannot be shut down from this dialog."
              : sel.node.kind === "mcp"
                ? "MCP bridge peers do not support remote session shutdown."
                : "This node cannot be shut down right now.";
          feedback = { tone: "warning", text: reason };
          requestRedraw();
          return;
        }
        confirmShutdown = sel.node;
        feedback = null;
        requestRedraw();
        return;
      }
    },
    invalidate,
    dispose,
  };
}

function renderNodeRow(
  node: MeshNodeView,
  selected: boolean,
  width: number,
  theme: Theme,
): string {
  const cursor = selected ? theme.fg("accent", "▸") : " ";
  const badge = peerKindBadge(node.kind, node.scope, node.pc);
  const status = styledNodeStatus(node.status, theme);
  const nameLabel = node.isSelf
    ? `${theme.bold(node.name)} ${theme.fg("accent", "(you)")}`
    : (selected ? theme.bold(node.name) : node.name);

  const left = `${cursor} ${badge} ${status}  ${nameLabel}`;
  // On narrow viewports keep the node kind, status, and name readable instead
  // of letting secondary right-column metadata crush the left side.
  const leftW = visibleWidth(left);
  const remaining = width - leftW - 2;
  if (remaining < 10) return truncateToWidth(left, width, "…");

  const metaParts: string[] = [];
  if (node.model && remaining >= 16) {
    metaParts.push(truncateToWidth(node.model, Math.min(24, remaining - 2), "…"));
  }
  if (node.uptimeS !== undefined && remaining >= 28) {
    metaParts.push(`up ${formatDurationShort(node.uptimeS * 1000)}`);
  }
  if (node.restartCount && node.restartCount > 0) metaParts.push(`↻${node.restartCount}`);
  if (metaParts.length === 0 && node.cwd) {
    metaParts.push(middleTruncatePath(node.cwd, Math.min(remaining, Math.max(10, Math.floor(width * 0.35)))));
  }

  const right = metaParts.length > 0 ? theme.fg("dim", truncateToWidth(metaParts.join(" · "), remaining, "…")) : "";
  return twoColumnLine(left, right, width);
}

function renderDelegationRow(
  d: DelegationView,
  selected: boolean,
  width: number,
  theme: Theme,
): string {
  const cursor = selected ? theme.fg("accent", "▸") : " ";
  const status = styledDelegationStatus(d.status, theme);
  const targetBadge = d.targetKind === "headless" ? "🤖 " : "";
  const target = selected ? theme.bold(`${targetBadge}${d.targetName}`) : `${targetBadge}${d.targetName}`;
  const dur = formatDurationShort(d.elapsedMs);
  // On compact widths show duration only on the row (full id is in the detail strip).
  const rightText = width >= 64 ? `${dur} · #${d.id.slice(0, 8)}` : dur;
  const right = theme.fg("dim", rightText);
  const rightW = visibleWidth(right);
  const prefix = `${cursor} ${status} → ${target}: `;
  const summaryBudget = width - visibleWidth(prefix) - rightW - 2;
  if (summaryBudget < 6) {
    const compactLeft = `${cursor} ${status} → ${target}`;
    return twoColumnLine(compactLeft, right, width);
  }
  const summaryText = truncateToWidth(d.summary, summaryBudget, "…");
  return twoColumnLine(`${prefix}${theme.fg("muted", summaryText)}`, right, width);
}

function renderDetailStrip(
  row: ListRow | undefined,
  width: number,
  theme: Theme,
): string[] {
  if (!row || row.kind === "header" || row.kind === "empty") {
    return [theme.fg("dim", "No item selected.")];
  }
  if (row.kind === "node") {
    const n = row.node;
    const line1 = `${theme.fg("muted", "Address:")} ${n.address ?? theme.fg("dim", "(not connected to broker)")}`;
    const meta: string[] = [];
    if (n.model) meta.push(`model=${n.model}`);
    if (n.daemonId) meta.push(`daemon=${n.daemonId}`);
    if (n.pid !== undefined) meta.push(`pid=${n.pid}`);
    if (n.uptimeS !== undefined) meta.push(`up=${formatDurationShort(n.uptimeS * 1000)}`);
    if (n.restartCount !== undefined && n.restartCount > 0) meta.push(`restarts=${n.restartCount}`);
    if (n.deadSince) meta.push(theme.fg("error", `DEAD since ${n.deadSince.slice(0, 19)}`));
    const line2 = n.cwd
      ? `${theme.fg("muted", "CWD:")} ${theme.fg("dim", middleTruncatePath(n.cwd, Math.max(16, width - 8)))}`
      : `${theme.fg("muted", "Scope:")} ${n.scope}${n.pc ? ` (${n.pc})` : ""}`;
    if (meta.length > 0) {
      return [line1, line2, `${theme.fg("muted", "Info:")} ${theme.fg("dim", meta.join(" · "))}`];
    }
    return [line1, line2];
  }

  const d = row.delegation;
  const line1 = `${theme.fg("muted", "To:")} ${d.to}  ${theme.fg("dim", `(${d.source} · id=${d.id})`)}`;
  const line2 = `${theme.fg("muted", "Task:")} ${truncateToWidth(d.summary, Math.max(12, width - 7), "…")}`;
  if (d.error) {
    return [line1, line2, `${theme.fg("error", "Error:")} ${truncateToWidth(d.error, Math.max(12, width - 8), "…")}`];
  }
  if (d.replySummary) {
    const countSuffix = d.replyCount > 1 ? ` (${d.replyCount} replies)` : "";
    return [
      line1,
      line2,
      `${theme.fg("success", `Reply${countSuffix}:`)} ${truncateToWidth(d.replySummary, Math.max(12, width - 16), "…")}`,
    ];
  }
  return [line1, line2, theme.fg("dim", `Elapsed: ${formatDurationShort(d.elapsedMs)} · awaiting reply`)];
}

/**
 * Opens the interactive Mesh & Headless Inspector overlay in TUI mode, or falls
 * back to a formatted `ctx.ui.notify(...)` text snapshot in non-TUI modes.
 */
export async function openMeshInspectorDialog(
  ctx: Pick<ExtensionContext, "ui"> & { mode?: string },
  deps: MeshDialogDeps,
): Promise<void> {
  const isTui = ctx.mode === "tui" && typeof ctx.ui?.custom === "function";
  if (!isTui) {
    const fresh = await deps.refresh().catch(() => deps.getSnapshot());
    ctx.ui.notify(formatMeshTextReport(fresh), "info");
    return;
  }

  await ctx.ui.custom<undefined>(
    (tui, theme, keybindings, done) => createMeshInspectorComponent(deps, tui, theme, keybindings, done),
    {
      overlay: true,
      overlayOptions: {
        anchor: "center",
        width: "88%",
        maxHeight: "86%",
        margin: 1,
      },
    },
  );
}
