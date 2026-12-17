# Plan 180: Headless Statusline Indicator and Mesh Inspector Dialog

## Context

Plan 167 enabled spawning invisible headless workers (`spawn_worktree { headless: true }`) under `pi-supervisord`. Once spawned, these workers join the local mesh and execute delegated tasks asynchronously through `agent_send`.

Right now, an interactive Pi user has no immediate visual feedback in the TUI when headless workers or mesh delegations are active. Checking what is running requires manually invoking `list_peers` or `/remote-pi daemons`.

This plan adds two complementary observability surfaces to `pi-extension`:

- **Statusline indicator**: A dedicated, event-driven footer slot (`remote-pi:headless`) that appears whenever headless workers, errored daemons, or active delegations are in progress, and stays hidden when idle.
- **Mesh & Headless Inspector Dialog**: An interactive TUI overlay (`/remote-pi mesh`, shortcut `Alt+M`) showing the current session, all active local/remote mesh nodes (distinguishing visible terminals from headless workers, persistent daemons, device daemons, and MCP peers), active/recent delegations, and safe quick actions.

## Design decisions

- **Strictly additive wire metadata**: Broker `PeerInfo`/`RegisterMsg`, cross-PC `peers_update`, and supervisor `DaemonInfo` gain optional fields only (`kind`, `busy`, `model`, `agent_name`). Mixed-version meshes and older supervisors degrade gracefully without breaking registration or delivery.
- **Observability never gates delivery**: Peer busy transitions (`peer_meta` -> `peer_updated`) are purely informational. Plan 34 reliable delivery stays untouched.
- **Zero context bloat**: Delegation tracking lives in-memory on `ext.delegations` (bounded ring buffer, capped 1-line summaries) and never injects tokens into LLM context.
- **Event-driven first, minimal supervisor sync**: Footer and dialog react immediately to broker events (`peer_joined`, `peer_left`, `peer_updated`), local tool hooks (`agent_send`, `agent_request`, `spawn_worktree`), and inbound replies. A lightweight 10 s supervisor sync runs only in interactive TUI mode while headless workers or crashed daemons exist, and stops automatically once none remain.
- **Thin-entry boundary preserved**: No heavy imports or `@earendil-works/pi-tui` code enter `src/index.ts` statically (plan 143). The dialog module loads lazily on command or shortcut invocation.
- **Safe quick actions**: Shutdown uses an inline two-step confirmation (`x` then `y`), dispatches graceful `$rp_control { op: "session_shutdown" }` for live peers or `callSupervisor({ op: "stop", id })` for crashed/starting supervisor slots, and refuses self, `device`, and `mcp` peers.

## Expected structure

### Protocol & session layer (`pi-extension/src/session/`)

- `peer_limits.ts`: Export `PeerKind`, `MAX_MODEL_LENGTH`, and `isValidPeerKind`; validate optional `kind`, `busy`, and `model` in `isBoundedPeerInfo`.
- `broker.ts`: Extend `PeerInfo` and `RegisterMsg` with optional `kind`, `busy`, `model`; accept `{ type: "peer_meta" }` messages addressed to `"broker"` and emit `{ type: "peer_updated" }` to local peers on change.
- `peer.ts` & `mesh_node.ts`: Accept optional `kind`, `busy`, `model` in options, send them during `register` (including failover reconnects), and expose `updateMeta()`.
- `broker_remote.ts`: Carry optional `kind`, `busy`, `model` in `peers_detailed` on regular cross-PC `peers_update` pushes.
- `delegations.ts`: Zero-dependency `DelegationTracker` tracking outgoing `agent_send` (non-reply) and `agent_request` delegations through `sending` -> `delivered` -> `completed` | `error`, correlated by `env.re`, with `markPeerLeft()` and `clearFinished()`.
- `tools.ts`: Hook `agent_send` (unicast, no `re`) and `agent_request` into the optional `DelegationTracker`.

### Supervisor layer (`pi-extension/src/daemon/`)

- `control_protocol.ts`: Add optional `busy`, `agent_name`, and `model` to `DaemonInfo`.
- `rpc_child.ts`: Expose `get model()` and sync `_busy` from any `get_state` response (including liveness pings).
- `supervisor.ts`: Inject `REMOTE_PI_DAEMON_KIND` (`device` | `transient` | `daemon`) into child env and expose `busy`, `model`, `agent_name`, and transient `dead_since` in `_listInfo()`.

### UI & wiring (`pi-extension/src/ui/`, `src/index.ts`, `src/main.ts`, `src/extension-state.ts`)

- `ui/mesh_snapshot.ts`: Pure snapshot builder merging current session, broker `peers_detailed`, supervisor `daemons`, pending headless spawns, and `DelegationTracker` entries into `MeshSnapshot`, `HeadlessStatusSummary`, `formatHeadlessStatus()`, and `formatMeshTextReport()`.
- `ui/footer.ts`: Add `remote-pi:headless` slot with optional theme tinting; clear when nothing is active.
- `ui/mesh_dialog.ts`: Interactive TUI overlay (`ctx.ui.custom` with `{ overlay: true }`) displaying current session, filterable nodes/delegations list, detail strip, live updates, and safe quick actions (`r` refresh, `x` -> `y` shutdown, `c` clear finished, `Tab` switch section, `1-4` filter, `Esc`/`q` close). Falls back to formatted `ctx.ui.notify()` outside TUI mode.
- `index.ts` & `main.ts`: Register `/remote-pi mesh` and `Alt+M` shortcut lazily, wire `peer_updated`, `updateMeta`, delegation reply correlation, and conditional supervisor sync.
- `mcp/mesh_server.ts`: Register MCP peers with `kind: "mcp"`.

## Steps

1. **Broker, peer, and supervisor metadata**
   - AC: Unit tests cover `register` with `kind`/`busy`/`model`, `peer_meta` -> `peer_updated` transitions, cross-PC `peers_detailed` propagation, and `DaemonInfo` enrichment without breaking legacy peers or existing tests.
2. **Delegation tracker & tool hooks**
   - AC: Unit tests verify `extractSummary`, full lifecycle (`sending` -> `delivered` -> `completed` / `error`), `env.re` reply correlation, `markPeerLeft`, `clearFinished`, ring cap, and `agent_send` reply exclusion (`re` set does not open an outgoing delegation).
3. **Snapshot builder, footer slot, and TUI dialog**
   - AC: Unit tests verify broker+supervisor merging (including Windows path normalization and legacy broker fallback), `formatHeadlessStatus` across all states, `updateFooter` slot rendering/clearing, and `mesh_dialog` rendering/width bounds/keyboard navigation/two-step shutdown confirmation/non-TUI fallback.
4. **Extension wiring & verification**
   - AC: `pnpm typecheck`, `pnpm test` (including `entry_lazy.test.ts` and `extension.test.ts`), and `pnpm build` all pass with zero errors.

## DoD

An interactive Pi user sees active headless workers, daemon errors, and in-flight delegations directly in the Pi statusline in real time, and can press `Alt+M` or run `/remote-pi mesh` to inspect the current session, all mesh nodes, and every delegation with safe quick actions.

## Next

- Optional cross-PC supervisor telemetry if remote daemon inspection is ever needed beyond peer-reported `kind`/`busy`/`model`.
- Optional per-worker log tail preview inside the dialog (`l` key reading `~/.pi/piper/daemons/<id>.log`).
