# Plan 181: Model Strength Tiers, Profiles, and Filtered AGY Inclusion in `list_models`

## Context

Orchestrator agents call `list_models` before delegating work via `spawn_worktree` or switching a peer with `model_set`. Today, two practical gaps slow down autonomous model selection:

- **No strength or constraint metadata**: `list_models()` only prints `provider/id — Name`. An agent cannot tell whether a model is `frontier` (best for hard architecture/reviews), `strong`, `mid`, or `fast` (cheap/local routine work), nor whether a model is restricted to a UTC flat-rate window (such as CheapestInference `17-01` UTC).
- **AGY models are hidden unless explicitly queried**: `list_models()` defaults to Pi's registry only, even when Antigravity (`agy`) is installed on the host. When `list_models({ agent: "agy" })` is called, it returns ~20 undifferentiated variants with no filtering or ranking.

## Design decisions

- **Tier-based strength scale**: Models are rated with four clear tiers: `fast`, `mid`, `strong`, `frontier`. Within each section, `list_models` sorts strongest-first (`frontier` -> `strong` -> `mid` -> `fast` -> unranked).
- **User-editable config file (`~/.pi/piper/models.json`)**: Profiles live on disk (overridable via `REMOTE_PI_MODELS_CONFIG` or `REMOTE_PI_HOME`), never hardcoded, because models, quotas, and personal preferences change often.
- **Unconfigured AGY models are filtered out by default**: On the agent `list_models` tool, AGY acts as an allowlist backed by `models.json` — only configured, non-hidden AGY models are listed unless `include_all: true` is passed. A single-line hint reports how many unconfigured AGY models were hidden. The allowlist applies to the agent tool only: the mobile app picker keeps the full AGY list minus explicit `hidden: true` entries, because the phone is the human's picker, not an orchestrator's shortlist.
- **Combined Pi + AGY default on the agent tool**: Calling `list_models()` with no `agent` parameter shows Pi models and (when AGY is installed on that host) configured AGY models in separate labeled sections (`## Pi` and `## AGY`). Passing `agent: "pi"` or `agent: "agy"` filters to one runtime.
- **No `current` marker on AGY lists**: AGY runs as a separate CLI process, so the Pi session's current model is never an AGY model and the extension does not track which model an `agy` terminal runs. `models_list { agent: "agy" }` therefore leaves `current` unset (it is optional on the wire, and the renderer only marks a provider/id match).
- **Backward-compatible wire contract**: Every new field on `WireModel`, `models_list`, and `rp_control_result` is optional (`tier`, `tags`, `note`, `window_utc`, `in_window`, `agent`, `agy_models`, `agy_hidden_count`, `pi_hidden_count`, `agy_available`). The mobile app's model picker keeps its per-agent lists without mixing AGY into Pi.

## Expected structure

- `pi-extension/src/actions/model_profiles.ts` (+ `.test.ts`): Config loader, safe glob matcher (`pi:`, `agy:`, exact, `*`), UTC window evaluator (`"HH-HH"`, end exclusive, overnight wrap), model enrichment, allowlist filtering, and tier sorting.
- `pi-extension/src/protocol/types.ts`: Optional profile fields on `WireModel`, optional `include_all` on `ListModelsMessage`/`RpControlRequest`, optional `agy_models`/`agy_hidden_count`/`pi_hidden_count`/`agy_available` on `models_list`/`RpControlResult`.
- `pi-extension/src/actions/handlers.ts`: Enrich Pi models and `current` in `handleListModels`, filtering explicit `hidden: true` entries unless `include_all: true`.
- `pi-extension/src/main.ts`: Combine Pi + filtered AGY on agent-tool / `$rp_control` `list_models` calls (omitting AGY when `agent: "pi"` or when AGY is not installed); keep mobile-app `list_models` strictly per-agent.
- `pi-extension/src/session/control_tools.ts` & `pi-extension/src/mcp/mesh_server.ts`: Add `include_all?: boolean`, render `[tier]`, `[in window … UTC]` / `[outside window … UTC]`, tags/notes, section headers, and hidden-count hints via shared `formatModelsCatalog`.
- `pi-extension/skills/agent-network/SKILL.md`: Document tiers, `include_all`, and `~/.pi/piper/models.json`.

## Steps

1. **Profile engine (`model_profiles.ts`)**: Load `~/.pi/piper/models.json`, match exact & glob keys, evaluate `windowUtc`, enrich/filter/sort `WireModel[]`.
   - AC: Unit tests cover exact vs glob precedence, `pi:`/`agy:` scoping, overnight UTC windows (`17-01`), AGY unconfigured filtering vs `include_all`, explicit `hidden: true`, malformed config resilience, and tier sorting.
2. **Protocol & dispatch wiring (`protocol/types.ts`, `handlers.ts`, `main.ts`)**: Wire enrichment and combined Pi+AGY agent dispatch while keeping mobile app and pre-181 peers compatible.
   - AC: Unit tests verify mobile app `list_models` stays single-agent, agent `list_models()` returns Pi + configured AGY, `agent: "pi"` omits AGY, `agent: "agy"` filters unconfigured AGY unless `include_all: true`.
3. **Agent & MCP formatters (`control_tools.ts`, `mesh_server.ts`, docs)**: Render tiers, windows, tags/notes, section headers, and hidden-count hints cleanly without breaking existing unconfigured formatting assertions.
   - AC: `pnpm typecheck`, `pnpm test`, and `pnpm build` all pass with zero errors.

## DoD

An agent calling `list_models()` sees both Pi models and curated AGY models annotated with user-configured strength tiers (`fast`/`mid`/`strong`/`frontier`), tags, notes, and live UTC window status, with unconfigured AGY noise filtered out unless `include_all: true` is requested.

## Next

- Optional slash command `/remote-pi models` to inspect or edit `~/.pi/piper/models.json` from inside Pi TUI.
- Optional mobile app display of `tier` badges in the Quick Actions model picker.
