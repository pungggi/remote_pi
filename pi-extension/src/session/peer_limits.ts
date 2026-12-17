import type { PeerInfo, PeerKind } from "./broker.js";

/** Shared wire limits measured in JavaScript UTF-16 code units (`.length`). */
export const MAX_PEERS_UPDATE_ENTRIES = 1024;
export const MAX_CWD_LENGTH = 4096;
export const MAX_NAME_LENGTH = 256;
export const MAX_ADDRESS_LENGTH = 4352;
export const MAX_MODEL_LENGTH = 128;

const VALID_PEER_KINDS: ReadonlySet<string> = new Set<PeerKind>([
  "interactive",
  "headless",
  "daemon",
  "device",
  "mcp",
]);

export function isValidPeerKind(value: unknown): value is PeerKind {
  return typeof value === "string" && VALID_PEER_KINDS.has(value);
}

export function isValidPeerModel(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= MAX_MODEL_LENGTH
    && !/[\0\r\n]/.test(value);
}

/** Plan/182 — start of the peer's current turn, in ms since the epoch. */
export function isValidBusySince(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Plan/182 — messages waiting in the peer's inbox: an integer, zero or more. */
export function isValidQueueDepth(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isBoundedPeerInfo(value: unknown): value is PeerInfo {
  if (!value || typeof value !== "object") return false;
  const { cwd, name, address, kind, busy, model, busy_since, queue, interrupt } = value as PeerInfo;
  if (
    typeof cwd !== "string" || cwd.length > MAX_CWD_LENGTH ||
    typeof name !== "string" || name.length > MAX_NAME_LENGTH ||
    typeof address !== "string" || address.length > MAX_ADDRESS_LENGTH
  ) {
    return false;
  }
  if (kind !== undefined && !isValidPeerKind(kind)) return false;
  if (busy !== undefined && typeof busy !== "boolean") return false;
  if (model !== undefined && !isValidPeerModel(model)) return false;
  if (busy_since !== undefined && !isValidBusySince(busy_since)) return false;
  if (queue !== undefined && !isValidQueueDepth(queue)) return false;
  if (interrupt !== undefined && typeof interrupt !== "boolean") return false;
  return true;
}

export function isBoundedPeerRoster(
  infos: readonly PeerInfo[],
): boolean {
  return infos.length <= MAX_PEERS_UPDATE_ENTRIES && infos.every(isBoundedPeerInfo);
}

export function isBoundedPeerAddresses(addresses: readonly unknown[]): boolean {
  return addresses.length <= MAX_PEERS_UPDATE_ENTRIES &&
    addresses.every((address) =>
      typeof address === "string" && address.length <= MAX_ADDRESS_LENGTH
    );
}
