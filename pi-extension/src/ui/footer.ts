/**
 * Footer renderer for the Pi TUI. Four status slots + window title.
 *
 * Slot keys (intentionally namespaced so other extensions don't collide):
 *   - remote-pi:headless    — active headless workers / daemon errors / delegations (plan/180)
 *   - remote-pi:session     — current local session + peer count
 *   - remote-pi:relay       — relay state (off / on / paired)
 *   - remote-pi:peer-active — active mobile device, if paired
 */
import type { HeadlessFooterBadge } from "./mesh_snapshot.js";

export interface FooterTheme {
  fg(color: "error" | "warning" | "accent" | "success" | "muted" | "dim", text: string): string;
}

export interface FooterContext {
  ui: {
    setStatus(key: string, value: string | undefined): void;
    setTitle(title: string): void;
    theme?: FooterTheme;
  };
}

export interface FooterState {
  session?: string;
  peerCount?: number;
  relayOn?: boolean;
  /** Active device session right now (drives the 📱 slot).
   *  Independent from `hasPairings` — a device may be paired globally
   *  in peers.json without being actively connected to THIS Pi process. */
  devicePaired?: string;
  /** At least one device has been paired with this machine before
   *  (peers.json is non-empty). Drives the 🟢/🟡 icon on the relay slot:
   *  🟢 when true (ready — devices can connect), 🟡 when false (first
   *  pairing needed). Pairing is per-machine (global), not per-process. */
  hasPairings?: boolean;
  /** Assigned agent name in the current session. Becomes the title prefix
   *  (e.g. "backend · foo · relay") when set. Falls back to "Pi" otherwise. */
  agentName?: string;
  /** Plan/180 — active headless sessions / delegations badge. Undefined clears the slot. */
  headlessBadge?: HeadlessFooterBadge;
}

const K_HEADLESS = "remote-pi:headless";
const K_SESSION = "remote-pi:session";
const K_RELAY = "remote-pi:relay";
const K_PEER = "remote-pi:peer-active";

export function updateFooter(ctx: FooterContext, state: FooterState): void {
  if (state.headlessBadge) {
    const { text, tone } = state.headlessBadge;
    const styled = ctx.ui.theme ? ctx.ui.theme.fg(tone, text) : text;
    ctx.ui.setStatus(K_HEADLESS, styled);
  } else {
    ctx.ui.setStatus(K_HEADLESS, undefined);
  }

  if (state.session) {
    const count = state.peerCount ?? 0;
    ctx.ui.setStatus(K_SESSION, `📡 ${state.session} (${count})`);
  } else {
    ctx.ui.setStatus(K_SESSION, undefined);
  }

  if (state.relayOn) {
    ctx.ui.setStatus(
      K_RELAY,
      state.hasPairings ? "🟢 relay" : "🟡 relay waiting for pairing",
    );
  } else {
    ctx.ui.setStatus(K_RELAY, undefined);
  }

  if (state.devicePaired) {
    ctx.ui.setStatus(K_PEER, `📱 ${state.devicePaired}`);
  } else {
    ctx.ui.setStatus(K_PEER, undefined);
  }

  // Terminal title — two parts only: `<agent-name> · <On|Off>`.
  // Pre-2026-05-24 the title carried three segments (`name · local · relay`),
  // but `local` was always the same string (single fixed UDS session) and
  // `relay` repeated information the relay slot already shows. Collapsed
  // to "name + relay state in plain English" — same info, clearer at a
  // glance: terminal tabs read like `backend · On` / `backend · Off`.
  const prefix = state.agentName?.trim() || "Pi";
  const relayState = state.relayOn ? "On" : "Off";
  ctx.ui.setTitle(`${prefix} · ${relayState}`);
}
