# Remote Pi — Protocol & Security

Documentação canônica do protocolo Remote Pi e do modelo de proteção.
Atualizada em 2026-07-18.

---

## Visão de 30 segundos

- **Mesh de agentes coding** rodando em múltiplos PCs do mesmo usuário
- **Cada PC** roda o `pi-extension` (Node.js daemon) com **uma Pi-key** Ed25519 no Keychain do sistema (macOS/Linux/Windows)
- **Celular** é o **autenticador inicial** (estilo WhatsApp Web QR) — depois do pareamento, PCs operam autonomamente entre si
- **Owner-key** Ed25519 vive no Keychain do celular (iOS Keychain / Android Block Store), sincroniza entre devices do mesmo Apple ID / Google Account
- **Relay** WebSocket roteia e armazena/verifica `mesh_versions` assinadas pelo Owner; autoriza co-membership direta
- **Cross-PC routing** por Pi-key canônica no Relay; a Extension `0.6` mantém por uma release o prefixo wire legado para interoperar com Extensions antigas, sem substituir aliases receiver-local públicos

---

## Identidades

| Chave | Algoritmo | Onde mora | Quem cria | Quem usa |
|---|---|---|---|---|
| **Owner-key** | Ed25519 | iOS Keychain (sync iCloud) / Android Block Store (sync Google) | App mobile no 1º boot | Assina `mesh_versions`, prova autoridade pra parear/revogar PCs |
| **Pi-key** | Ed25519 | `@napi-rs/keyring` no PC (Keychain macOS / libsecret Linux / Credential Manager Windows). Fallback `~/.pi/remote/identity.json` (`0600`) com warning em sistemas headless | pi-extension no 1º boot | Autentica a conexão WS no relay e fornece a identidade técnica canônica usada no `from_pc` autenticado e no roteamento por `to_pc`; não assina envelopes cross-PC individuais |
| **App-key** | Ed25519 efêmera | RAM do app mobile | App por sessão de pareamento | Establishment de canal autenticado durante pair |

**Identidade técnica** de cada Pi/PC é a chave pública Ed25519 bruta de 32 bytes. Nas fronteiras do protocolo, Pi-key e Owner-key usam Base64 RFC 4648 padrão **com padding** como representação canônica; entradas URL-safe ou sem padding podem ser aceitas apenas para normalização. Nicknames e aliases locais efetivos nunca substituem essa identidade técnica.

**Constraint fixada**: "1 Pi-key por PC; troca de hardware = re-pareamento". Não há migração de Pi-key entre máquinas. Owner-key compensa (Owner sincroniza cross-device via Keychain do sistema).

---

## Camadas do protocolo

```
┌─────────────────────────────────────────────────────────────────────┐
│  Agent layer       Pi coding agent (futuro: Claude Code, OpenCode)  │
├─────────────────────────────────────────────────────────────────────┤
│  Envelope          {from, to, id, re, body}  — JSONL 5 campos       │
├─────────────────────────────────────────────────────────────────────┤
│  Routing           Local UDS broker  /  Cross-PC via relay forward  │
│                    Público [<alias-local-do-receptor>:]<cwd>@<agent>│
│                    Local <cwd>@<agent>; `broker` reservado          │
├─────────────────────────────────────────────────────────────────────┤
│  ACK protocol      received | busy | denied | timeout               │
│                    Broker/BrokerRemote gera ACK sem LLM             │
├─────────────────────────────────────────────────────────────────────┤
│  Transport         UDS (local)  /  WebSocket sobre TLS (relay)      │
├─────────────────────────────────────────────────────────────────────┤
│  Trust             Ed25519 challenge-response                       │
│                    Owner-sig em mesh_versions                       │
└─────────────────────────────────────────────────────────────────────┘
```

---

## Envelope

Formato único pra todo o sistema. Funciona local (UDS) e cross-PC (relay forward).

```text
{
  "from": "<sender-name>",
  "to": "<recipient-name>" | ["<r1>", "<r2>"] | "broadcast",
  "id": "<UUID v7 normal gerado pela Extension>",
  "re": "<id-of-message-being-replied-to>" | null,
  "body": <any JSON>
}
```

Naming:
- **Local**: `<cwd>@<agent>`; `broker` é um endereço local reservado.
- **Endereço público**: `[<alias-local-do-receptor>:]<cwd>@<agent>`; o alias é apresentação/roteamento local ao receptor, não identidade estável nem alegação do remetente.
- Cada byte UTF-8 fora de `[A-Za-z0-9._-]` no nickname vira `%HH` literal em maiúsculas. Assim `:`, `%`, `~`, espaços, controles e Unicode nunca aparecem crus; `~<prefixo-base64url-da-chave>` é reservado para resolver colisões.
- Para cada chave canônica, coletam-se candidatos de nickname não vazios das contribuições Owner diretas e escolhe-se o menor já codificado em ASCII; em empate, vence o menor UTF-8 bruto. Ausente/vazio usa `pc-<prefixo-base64url-da-chave-canônica>` com prefixo inicial de 8 caracteres. Reservam-se todas as bases e, em colisões, cada candidato recebe `~<prefixo-da-chave-base64url>`, expandido adaptativamente dos 8 caracteres até a chave completa de 43 caracteres para não colidir; assim chave→alias e alias→chave são bijetivos.
- Ao enviar, um alias remoto conhecido vence primeiro. A exceção é um endereço Windows de drive absoluto (`C:\...@agent`) exatamente registrado, que permanece local; outros endereços locais exatos são fallback quando não resolvem para alias remoto. O alias remoto resolve para a Pi-key canônica e o `to_pc` canônico é o alvo técnico.
- Durante a compatibilidade de uma release da Extension `0.6`, o prefixo cross-PC no wire é o nickname assinado bruto selecionado deterministicamente ou, sem nickname, os primeiros 8 caracteres da Pi-key canônica Base64 padrão com padding. Esse label legado nunca vira identidade, autorização ou endereço público.
- Ao receber pelo relay, o broker renderiza `envelope.from` com seu próprio alias local para `from_pc` e remove apenas o prefixo de apresentação/compatibilidade de destino: o relay já entregou ao PC autenticado selecionado por `to_pc`. ACKs retornam ao `from` wire exato recebido.

UUID v7 garante ordenação temporal sem coordenação para envelopes normais gerados pela Extension.

---

## ACK protocol

Em unicast, cada chamada de `agent_send` aguarda um ACK rápido (default 5s) gerado pelo `Broker` local ou pelo `BrokerRemote` receptor após a entrega — não pelo LLM. Custo: microsegundos local, milissegundos cross-PC. Os resultados públicos atuais de unicast são `received | denied | timeout`; broadcast é enviado como `sent`, sem ACK.

| Status compatível de ACK | Significado |
|---|---|
| `received` | Peer online aceitou/recebeu a mensagem, inclusive durante um turn; ela será processada no turno atual ou seguinte. |
| `busy` | Compatibilidade defensiva com um broker líder antigo: a mensagem foi descartada. Não é comportamento atual; reinicie/substitua o líder antigo antes de reenviar. |
| `denied` | Nenhum broker confirmou o endereço. Cross-PC, só é final após uma espera curta em que um `received` vence; `answers` lista os brokers que negaram (pid). |
| `timeout` | ACK não chegou em 5s; silêncio genuíno não tem reason. |

**Target presence on `received` ACKs (plan/182 PR2):** when `status` is `received`, the broker (local `Broker` or cross-PC `BrokerRemote`) copies three optional observability fields from the target's peer record into the ACK body:

| Optional field | Type | Meaning |
|---|---|---|
| `busy` | `boolean` | Whether the target is currently mid-turn, from its published `register` / `peer_meta` presence (plan/180). |
| `busy_since` | `number` | Start of the target's current turn (positive safe integer, ms epoch). Present only while `busy: true`; cleared when the turn ends. |
| `queue` | `number` | Messages waiting in the target's inbox at ACK time, ahead of this message (safe integer `>= 0`). |
| `interrupt` | `boolean` | Whether the target accepts priority interrupts (`$rp_interrupt`, plan/183). Absent on older builds or MCP hosts; absence means unknown, never off. |

- **Source of truth:** Pi peers publish `busy` and `busy_since` on turn start/end, `interrupt` at join (from `REMOTE_PI_INTERRUPT`, default `true`) and on `/remote-pi interrupt on|off`, and coalesce `queue` changes (at most one `peer_meta` frame per 100 ms window). MCP peers (`mesh_server`) publish `busy` from the host's conversation state (AGY hooks) and `queue` from their unread count.
- **Compatibility:** every field is optional and observability-only. A target or broker on an older build omits the fields; absence means "unknown", never "idle" or "interrupts off", and never gates delivery or changes ACK timing (plan/25, plan/34).
- **No roster flood:** `busy_since`, `queue`, and `interrupt` update the broker's peer record without broadcasting `peer_updated` events.

Os motivos fechados do relay são `offline`, `not_authorized` e `bad_envelope`: `offline → timeout`; `not_authorized | bad_envelope → denied`. O resultado carrega reason/error explícito (`transport_error: <reason>`) quando o relay confiável o informou.

No cross-PC o relay entrega o envelope às conexões do PC alvo que anunciam o endereço no roster `peers_update` (a todas, quando nenhuma anuncia; issue #140), e cada broker local responde pelos seus peers. Um `denied` por isso é segurado 500 ms no destino e mais 300 ms no sender, para um `received` chegar primeiro (issue #140). O host deve ter um só broker: a eleição de líder só remove o socket que o próprio probe recusou, e um líder cujo caminho foi tomado se retira. Os motivos do relay não esperam.

**Reply de conteúdo** é assíncrona: peer responde com **outro send normal** carregando `re: <send-id-original>`. Sender vê a reply na inbox no próximo turn. `agent_request` continua disponível apenas como comportamento legado/deprecado; o fluxo preferido é `agent_send` + reply assíncrona.

---

## Inbox access while busy and `seen` receipts (plan/182)

`received` means queued. A busy Pi peer keeps the message in a per-session
FIFO and reads it when its turn ends (plan/150). Plan/182 adds an early-read
path and changes nothing about that default.

**Tools (Pi peers)**

- `mesh_inbox_peek` lists the FIFO (id, sender, age, preview) without
  changing it.
- `mesh_inbox_take({ id? })` removes one envelope from the FIFO and hands it
  to the agent mid-turn. Without `id`, the oldest. A taken envelope is never
  delivered a second time.

**Inbox notice**: while the FIFO is not empty, the peer's next model call gets
one notice with up to three entries, each with its `id`. While a receipt is
unread, the notice carries one line about it, also when the FIFO is empty.
It exists only in the model context: it is not written to the transcript,
and a session with an empty FIFO and no unread receipt gets nothing.

**`seen` receipt**: `mesh_inbox_take` answers each taken envelope with a
normal envelope to the exact `from` the message carried. The body names the
taken message with a reserved key, like `$rp_control`, and `re` stays `null`:

```json
{ "$rp_seen": "<id of the taken message>" }
```

| Rule | Meaning |
|---|---|
| Informational only | Any peer can send one. Nothing gates on it. |
| Means "read early", not "answered" | Only `mesh_inbox_take` sends it. A message read at the end of the recipient's turn sends none. |
| Never starts a turn | A Pi peer records it and drops it before the inbox. |
| Not a reply | It settles neither a delegation (plan/180) nor a pending `agent_request`. |
| Not durable | Kept in memory per process, newest 50, one entry per message and reader. |
| Shown until read | `mesh_inbox_peek` lists it. The inbox notice carries one line about it until the agent peeks or the turn in which it was shown ends. |

- **Old Pi peers** (before plan/182) deliver the small JSON body as an
  ordinary message at their next turn. Because `re` is `null`, they neither
  resolve a pending `agent_request` with it nor settle a delegation through
  it.
- **MCP hosts** (AGY) drop receipts before the conversational inbox.
- **Cross-PC** uses the same envelope. The receipt goes to the `from` the
  message carried, as ACKs do.

---

## Priority interrupts (plan/183)

An urgent message reaches a busy Pi peer before its next model request (**priority, not abort**: running tool calls and generations still finish normally).

- **Wire marker (`$rp_interrupt`):** Pi and MCP `agent_send({ to, body, re?, interrupt: true })` set the reserved body key `"$rp_interrupt": true` (wrapping non-object bodies under `{ "message": body, "$rp_interrupt": true }`). When `interrupt !== true` (and always for broadcast and `agent_request`), both tools strip any caller-supplied `"$rp_interrupt"` key from object bodies via `withoutInterruptKey`. Additive: an older Pi peer delivers it as an ordinary message at turn end.
- **Receiver steer path:** a busy Pi peer with interrupts enabled (`ext.interruptEnabled`) and per-run budget remaining (at most **3** steered messages per run, reset at `agent_start`) bypasses the FIFO via `pi.sendMessage(..., { deliverAs: "steer", triggerTurn: true })`, posts the app `tool_request`/`tool_result` pair plus a terminal `ctx.ui.notify`, and replies to `env.from` with a `steered` receipt:

```json
{ "$rp_steered": "<id of the steered message>" }
```

- **Fallbacks:** idle peers, sessions with interrupts switched off (`/remote-pi interrupt off` or `REMOTE_PI_INTERRUPT=off`), a 4th+ interrupt in the same run, or a thrown `sendMessage` fall back to the ordinary FIFO with no `steered` receipt.
- **`steered` receipt rules:** `re` stays `null`; informational only (never starts a turn, never enters the inbox, and never settles a delegation or `agent_request`); surfaced in `mesh_inbox_peek` and the inbox notice line next to `seen` receipts.
- **Presence (`interrupt`):** Pi peers publish `interrupt: true|false` in `register`, `peer_meta`, `list_peers` (`peers_detailed`), cross-PC `peers_update`, and `received` ACKs. The broker drops non-boolean values. If `agent_send(..., { interrupt: true })` (Pi or MCP) receives an ACK with `interrupt: false`, the tool text notes that the target has interrupts off and the message waits as an ordinary one.
- **AGY / MCP limit (plan/183 PR2):** AGY runs through the MCP server and hooks, so urgent messages do **not** steer or preempt a running AGY turn and emit no `$rp_steered` receipt. Instead, they take effect at AGY's next hook or idle wakeup: `MeshInbox` (`get_messages` / `wait_for_message`) and inbox sidecar previews return `$rp_interrupt: true` messages before ordinary unread ones (arrival order preserved within each group), and the `PreInvocation` nudge, `Stop` continuation (`mesh_hook.mjs`), and idle `mesh-watcher` wake notification (`conversation_registry.ts` / `watcher.mjs`) name the urgent message first and start with `URGENT` when the lead listed item is urgent.

---

## Cross-PC routing

Hoje cross-PC é mediado pelo relay (não P2P direto — fica pra futuro).

A Extension `0.6` inclui por uma release um label wire legado para a janela
mixed-version. Nova↔antiga funciona quando os dois lados selecionam o mesmo
nickname assinado, único e sem `:`, ou quando nenhum tem nickname e ambos usam o
prefixo de 8 caracteres da chave Base64 padrão canônica. Nicknames com delimitador
ou colisão e visões divergentes de nickname não são cobertos; o receptor antigo
pode descartá-los silenciosamente. Por isso todos os participantes Extension/MCP
devem ser atualizados na mesma janela de manutenção, não gradualmente.

### Frame wire WS (Pi-A → Relay)

```jsonc
{
  "type": "pi_envelope",
  "to_pc": "<Pi-B-key Base64 RFC 4648 padrão com padding>",
  "envelope": {
    "from": "<label-wire-legado-de-A>:/Users/alice/projeto@frontend",
    "to": "<label-wire-legado-de-B>:/home/bob/projeto@backend",
    // demais campos do envelope
  }
}
```

### Frame entregue pelo relay (Relay → Pi-B)

```jsonc
{
  "type": "pi_envelope_in",
  "from_pc": "<Pi-A-key canônica Base64 RFC 4648 padrão com padding, autenticada>",
  "envelope": { /* envelope encaminhado */ }
}
```

### Qual conexão do PC alvo recebe (issue #140)

Uma chave de PC pode ter várias conexões (vários processos Pi, keeper, daemon), e cada broker local atrás de uma responde pelos seus peers. O relay entrega um unicast `to = "<pc>:<endereço local>"` só às conexões que anunciaram esse endereço no roster `peers_update` que elas mesmas enviaram. Quando nenhuma anuncia (ainda sem roster, peer que acabou de mudar de broker), entrega a todas, como antes. Envelopes de controle `_broker_remote` vão sempre a todas. O roster é estado de roteamento em memória: nunca é logado nem persistido, e some com a conexão.

### Autorização e anti-spoof

Antes de consultar presença do destino, o Relay permite `A → B` somente se encontrar **um** blob corretamente assinado por um Owner que liste diretamente ambas as Pi-keys. Essa checagem valida assinatura e conteúdo, mas não prova que o Owner pareou ou controla qualquer Pi. Não há fechamento transitivo: `{A,B}` e `{B,C}` não autoriza `A → C`. Um membro malformado invalida toda a contribuição daquele Owner. O cache por remetente é limitado a 1.024 entradas; grants positivos expiram em até 60 segundos e misses negativos em 1 segundo.

No receptor, `from_pc` canônico e autenticado é a única identidade técnica: ele deve pertencer ao snapshot de irmãos diretos, ou o frame é rejeitado. O receptor substitui o prefixo de `envelope.from` pelo seu alias local para essa chave e remove só o prefixo de apresentação/compatibilidade de `envelope.to`, pois `to_pc` já selecionou o destino técnico. Texto de nickname/prefixo enviado pelo remetente nunca é identidade nem regra anti-spoof.

### Erros de transporte com proveniência confiável

O relay envia erros como o seguinte `pi_envelope_in` reservado:

```jsonc
{
  "type": "pi_envelope_in",
  "from_pc": "_relay",
  "envelope": {
    "from": "_relay",
    "to": "<endereço original não vazio ou _unknown>",
    "id": "<UUID válido para o parser da Extension; atualmente UUIDv4>",
    "re": "<UUID original válido ou null>",
    "body": {
      "type": "transport_error",
      "reason": "offline | not_authorized | bad_envelope"
    }
  }
}
```

Somente esse outer autenticado, com essa gramática interna exata, reason fechado e correlação UUID válida, pode virar localmente `from: "broker"` e liquidar uma operação pendente. Um erro confiável é consumido internamente no máximo uma vez. Frames outer privilegiados `_relay` malformados são descartados. Já conteúdo com forma `transport_error` de um peer comum — inclusive texto `_relay` — continua conteúdo comum de inbox/handler, mas nunca liquida pending maps nem ganha proveniência `broker`.

### Compatibilidade e rollout

Implante o Relay `0.3` primeiro: uma Extension antiga pode consumir os erros UUID do Relay novo. Depois coordene a atualização para Extension `0.6` e minimize o período com Extensions antigas e novas, pois a interoperabilidade de wire labels mistos fora dos casos limitados descritos acima permanece adiada. A Extension `0.6` aceita o ID legado lowercase de 32 hex apenas no caminho autenticado e fechado de erro `_relay`, para Relay antigo ou rollback do Relay; esse shim não é o motivo de Relay-first ser seguro. Envelopes comuns continuam exigindo UUID.

---

## Mesh membership

`mesh_versions` é o "cartório" assinado pelo Owner.

### Estrutura

Blob canônico decodificado e assinado pelo Owner:

```json
{
  "version": 7,
  "issued_at": 1780000000000,
  "owner_pk": "<Owner-key Base64 padrão com padding, 32B>",
  "members": [
    { "remote_epk": "<Pi-key Base64 padrão com padding, 32B>", "relay_url": "wss://...", "paired_at": "2026-05-22T...", "nickname": "casa" },
    { "remote_epk": "<Pi-key Base64 padrão com padding, 32B>", "relay_url": "wss://...", "paired_at": "2026-05-23T...", "nickname": null }
  ]
}
```

O envelope wire/storage carrega esse JSON canônico como `blob` Base64 e sua assinatura Ed25519 como `sig` Base64:

```json
{
  "blob": "<Base64 padrão do JSON canônico acima>",
  "sig": "<Base64 padrão da assinatura Ed25519 do blob por owner_sk>"
}
```

`nickname` pode faltar, ser `null` ou string. Apenas contribuições Owner válidas que contêm diretamente a Pi local podem adicionar irmãos; histórico, transitividade e nickname não concedem confiança.

### Storage

Relay armazena o blob inteiro em SQLite, indexado por `owner_pk_hash`: SHA-256 em hexadecimal minúsculo dos 32 bytes brutos decodificados da Owner-key.

- **POST /mesh/<hash>**: cliente publica nova versão (relay verifica assinatura + version monotônica)
- **GET /mesh/<hash>**: cliente lê última versão; valida assinatura localmente

LWW (last-write-wins) em conflito concorrente. Anti-rollback via version monotônica.

### Self-revoke

Pi-extension faz polling periódico. Se sua Pi-pubkey saiu de `members`, faz self-revoke (sai do mesh) graciosamente.

Detalhes em `plan/24-mesh-membership.md`.

---

## App actions

Vocabulário curado de ações tipadas que o app mobile invoca sobre a sessão do Pi pareado. **Não é** um picker genérico de slash commands — cada ação tem payload estruturado e mapeia pra uma API pública do SDK. Pi-extension lida; app não parseia nada.

| Action | ClientMessage | SDK call no pi-extension |
|---|---|---|
| Compact context | `session_compact` | `ctx.compact()` |
| New session | `session_new` | `ctx.newSession()` |
| Quit session | `session_shutdown` | `ctx.shutdown()` + daemon exit 0 |
| Set model | `model_set {provider, model_id}` | `ModelRegistry.find(...)` + `pi.setModel(model)` |
| Set thinking | `thinking_set {level}` | `pi.setThinkingLevel(level)` |
| List models | `list_models` | `ModelRegistry.getAvailable()` |

### Wire — exemplos

```json
// Request
{ "type": "session_compact", "id": "<uuid>" }

// Success reply
{ "type": "action_ok", "in_reply_to": "<uuid>", "action": "session_compact" }

// Failure reply
{ "type": "action_error", "in_reply_to": "<uuid>", "action": "session_compact",
  "error": "compact unavailable (no active session ctx)" }
```

```json
// Model list request → reply
{ "type": "list_models", "id": "<uuid>" }
{
  "type": "models_list",
  "in_reply_to": "<uuid>",
  "models": [
    { "id": "claude-opus-4-7", "name": "Claude Opus 4.7", "provider": "anthropic",
      "reasoning": true, "context_window": 200000 }
  ],
  "current": { "id": "claude-opus-4-7", "name": "Claude Opus 4.7", "...": "..." }
}
```

### Starting a session: agent, model and device (plan/173)

A session started from the app can name **which agent** runs and **with which
model**. Both are optional. A request without the new fields behaves exactly
as before.

| Field | On | Meaning |
|---|---|---|
| `agent` | `open_terminal_request`, `start_session_request` | `"pi"` (default) or `"agy"` (the Antigravity CLI, via `remote-pi agy`) |
| `provider`, `model_id` | the same two requests | A model for THIS session only: `--model <provider>/<id>` for Pi, `--model <id>` for AGY |
| `agent` | `list_models` | `"agy"` lists AGY's models on that device instead of Pi's registry |
| `agent` | `models_list` | Echoes a non-Pi catalogue |

- **Validation.** An unknown agent is an error, never a fallback to Pi. A
  model needs both halves. Both halves must pass `SAFE_MODEL_TOKEN`. For AGY,
  an id outside the device's catalogue is refused while that catalogue is
  available; while it is not (signed out, offline, or too slow to answer
  before a start) AGY decides itself.
- **One wire shape.** A model is always `{ provider, id, name }`. For AGY the
  provider is a display grouping derived from the id (`claude-*` →
  `anthropic`, `gemini-*` → `google`, `gpt-*` → `openai`), and only the id
  reaches the AGY command line.
- **No chat for AGY.** An AGY terminal is not shown as a chat in the app. The
  app says where it runs and offers to open the terminal.

```json
// Start AGY on the device with one model, in the folder's own terminal
{ "type": "start_session_request", "id": "<uuid>", "cwd": "C:\\proj",
  "agent": "agy", "provider": "google", "model_id": "gemini-4-neon-high" }

// The device describes itself (served by the device daemon)
{ "type": "device_info_request", "id": "<uuid>" }
{ "type": "device_info_result", "in_reply_to": "<uuid>", "ok": true,
  "host": { "platform": "android", "label": "localhost", "terminal": "tmux" },
  "agents": ["pi", "agy"], "version": "0.11.0" }
```

`device_info_result.host.platform` is one of `windows`, `android`, `macos`,
`linux`, `other`. `host.terminal` says how a started terminal appears there:
`wt`, `window`, `tmux` or `none`. On a failure the reply is `ok:false` with an
empty `agents` list and a `message`.

### Model profiles: tiers, windows, and curated AGY (plan/181)

`~/.pi/piper/models.json` on the Pi host gives models a strength tier, an
optional UTC availability window, tags, and a note. Every field below is
optional. A peer or app that predates plan/181 ignores it, and a host without
profiles sends exactly the old shape.

| Field | On | Meaning |
|---|---|---|
| `tier` | a model in `models_list` / `rp_control_result` | `fast`, `mid`, `strong`, or `frontier` |
| `window_utc`, `in_window` | the same | A `"HH-HH"` UTC window (end exclusive, may wrap overnight) and whether it was open when the list was built |
| `tags`, `note` | the same | Hints from the profile, such as `["coding", "review"]` and a short note |
| `include_all` | `list_models` and `$rp_control` `list_models` | Also list the models the profile hides |
| `agent` | `list_models` | `"agy"` asks for AGY models only, `"pi"` for Pi models only |
| `agy_models`, `agy_available`, `agy_hidden_count` | `models_list` / `rp_control_result` | An agent-tool call without `agent` adds the configured AGY models as a separate list |
| `pi_hidden_count` | the same | How many Pi models the profile hid |

- **Strongest first.** A list is sorted `frontier` > `strong` > `mid` > `fast` >
  unranked. Models in the same tier keep their original order.
- **AGY is an allowlist for agents.** On the agent `list_models` tool, AGY
  models without a profile entry are left out of the default answer. The
  hidden count says how many, and `include_all: true` lists them.
- **The app picker is unchanged.** The mobile app keeps one list per agent and
  ignores the profile fields. It will read them when it starts to show tiers.

```json
// Agent tool, no agent named: Pi models plus the configured AGY models
{ "type": "list_models", "id": "<uuid>" }
{
  "type": "models_list", "in_reply_to": "<uuid>",
  "models": [
    { "id": "deepseek-v4.1-flash", "name": "DeepSeek V4.1 Flash",
      "provider": "cheapestinference", "tier": "mid", "window_utc": "17-01",
      "in_window": true, "note": "Flat-rate evening slot" }
  ],
  "agy_available": true,
  "agy_models": [
    { "id": "claude-opus-5-5-high", "name": "Claude Opus 5.5 (High)",
      "provider": "anthropic", "tier": "frontier" }
  ],
  "agy_hidden_count": 19
}
```

### Device daemon control (plan/168)

Verbos de reparo para o daemon always-on, roteados pra room `device` como
qualquer action. Servidos por um de DOIS caminhos (trust model):

- **Daemon vivo**: o próprio daemon responde de dentro do processo pi.
  `restart` faz ack PRIMEIRO e depois crash-exita (exit 1) — o supervisor
  crash-respawna com `--continue` (conversa preservada). `status` reporta
  pid/uptime nativos do processo.
- **Room escura** (daemon wedged/morto): o keeper do supervisor segura a
  room `device` em modo **control-only** — conecta SEM `roomMeta`, nunca
  publica meta, nunca aparece como sessão (filtro plan/120 intacto). Serve
  APENAS `daemon_control` (outros verbos são ignorados; op desconhecida →
  `action_error`); o supervisor mata e respawna o filho. Um daemon real
  sempre ganha a room de volta (yield do keeper no hello).

Kill-switch: `allow_remote_session_control:false` recusa os dois caminhos
com `action_error` (mesmo switch do session control, plan/161).

```json
// Request (op = "restart" | "status"; "daemon" opcional, default "device")
{ "type": "daemon_control", "id": "<uuid>", "op": "restart" }

// restart ok — daemon vivo OU supervisor via keeper (pid quando conhecido)
{ "type": "action_ok", "in_reply_to": "<uuid>", "action": "daemon_control",
  "result": { "op": "restart", "daemon": "device", "restarted": true,
              "note": "...", "pid": 12345 } }

// status ok — linhas ao vivo
{ "type": "action_ok", "in_reply_to": "<uuid>", "action": "daemon_control",
  "result": { "op": "status", "daemons": [
    { "id": "device", "cwd": "/home/me", "state": "running",
      "pid": 12345, "uptime_s": 3600 } ] } }

// kill-switch / op desconhecida
{ "type": "action_error", "in_reply_to": "<uuid>", "action": "daemon_control",
  "error": "remote session control disabled on this peer (allow_remote_session_control:false)" }
```

O app (Projects screen) usa isso no fluxo de auto-reparo: diagnostica o erro
(sem relay ≠ daemon offline), espera 10 s de grace, dispara UM `restart`,
espera ≤10 s o daemon real re-anunciar a room (meta presente = vivo; o
keeper nunca anuncia) e refaz UM `list_projects`. Falha → botão Retry
restart. Detalhes das camadas de detecção: `pi-extension/docs/daemon.md`.

### `open_terminal_result.method` — value `tmux` (plan/173)

Additive and backward compatible. `method` stays optional and diagnostic
(`"wt" | "window" | "none"` before). A Termux (Android) host answers
`"tmux"` because a phone session runs as a detached tmux session named
after the relay room. An app that predates plan/173 maps an unknown value to
`null` and loses only that detail; `ok` and `message` are unchanged.

```json
{ "type": "open_terminal_result", "in_reply_to": "<uuid>", "ok": true,
  "message": "Opened tmux session <room> at: /path — running pi --continue (attach on the phone with: tmux attach -t <room>)",
  "method": "tmux" }
```

### Thinking levels (enum fixo)

```
"off" | "minimal" | "low" | "medium" | "high" | "xhigh"
```

`"xhigh"` só é honrado em famílias de modelo específicas (Anthropic 4.x reasoning, OpenAI o-series). Pi cai pra um nível vizinho quando não suporta — sem erro.

### Side-effects

Os replies (`action_ok` / `models_list`) só confirmam dispatch. Efeitos visíveis chegam pelos canais normais:
- Compact concluído → `agent_chunk`/`agent_done` no chat
- Modelo trocado → evento `model_select` broadcast pra todos os owners conectados
- Nova sessão → `pair_ok` (ou equivalente) com novo `session_started_at`

### Por que ações tipadas em vez de picker genérico

O SDK `@mariozechner/pi-coding-agent` não expõe API genérica de invocação dos slash commands builtin (`/compact`, `/model`, `/fork`, `/copy`, etc.) — apenas alguns têm equivalente em `ExtensionContextActions`. Tentar espelhar o picker do TUI exigiria mirror manual da lista builtin + matriz de invocabilidade + UX de chip canonizado, com vários comandos sendo só hint informativo. Vocabulário tipado é mais simples, mais honesto, e cobre 100% das ações que fazem sentido em mobile. Padrão validado pelo adapter `pi-telegram` (mesmo abordagem: vocabulário curado, sem picker genérico).

Detalhes em `plan/28-pi-commands.md`.

## Agent mesh session control (plan/161)

Agents da mesh (Pi via tools da extensão; Claude/Agy via MCP `remote-pi-mesh`)
controlam sessões com o MESMO vocabulário tipado das App actions acima — os
handlers são os mesmos, só muda o transporte. Cada tool aceita `target` opcional:

- **`target` omitido** (Pi only) → execução LOCAL contra a própria sessão via
  `_runSessionAction` → `_dispatchSessionAction` (o mesmo código do path do
  app; a tool resolve com o reply `action_ok`/`action_error`/`models_list`).
- **`target` = address do `list_peers`** → envelope `$rp_control` enviado por
  `peer.request()` (30s). A extensão do ALVO intercepta em `peer.onMessage`
  ANTES da entrega conversacional — a requisição nunca entra no contexto LLM
  do alvo — executa os mesmos handlers e responde com envelope normal
  `re=<id>` carregando `rp_control_result`.

| Tool | Op no envelope | Handler no alvo |
|---|---|---|
| `session_compact {target?}` | `session_compact` | `ctx.compact()` |
| `session_reset {target?}` | `session_new` (nome do op no wire — difere do nome da ferramenta) | `ctx.newSession()` (contexto novo, MESMO processo) |
| `model_set {provider, model_id, target?}` | `model_set` | registry + `pi.setModel()` + persist |
| `list_models {target?}` | `list_models` | registry + `scopedModels` |
| `session_shutdown {target?}` (plan/166) | `session_shutdown` | `ctx.shutdown()` com `defer_if_busy:true` — ver regras |
| `spawn_worktree {branch?, base?, provider?, model_id?, headless?, target?}` | `spawn_worktree` | `createWorktree()` (plan/108) + `openTerminalTab` rodando `pi` (`--model provider/id` opcional — flag padrão da CLI); com `headless:true` → `start_transient` no supervisor (`pi --mode rpc`, plan/167) |
| *(interno, plan/170)* — fanout disparado pela bridge do pi-ask | `ask_notice {open, room_id, flow_id, title?, question_count?}` | SÓ o device daemon (guarda `myRoomId === "device"`): faz broadcast de `pending_ask` na sala `device` via `_broadcastToActive` (jornal plan/145 — re-attach pega via `report_seq`) |

Regras:

- **Self-address é recusado** (omita `target` para agir em si mesmo); em MCP
  runtimes o `target` é obrigatório (Claude/Agy não têm sessão Pi própria).
- **`spawn_worktree` reusa a lógica plan/108/112**: validação de branch, reuso
  de worktree existente, config `auto_start_relay` — a sessão nova entra na
  mesh como peer próprio (aparece no `list_peers`; mande a tarefa via
  `agent_send`).
- **`headless:true` (plan/167)**: em vez de terminal visível, um worker
  TRANSIENTE sob o Piper supervisor (`pi --mode rpc -e <ext> --approve
  -ne --continue [--model p/m]`) — sem janela, mesmo endereço de peer
  (`<worktree>@<agent_name>`), `agent_send`/`session_shutdown` funcionam
  igual. Enquanto vivo o supervisor reinicia em crash (retomando a session
  — divergência documentada vs. o path visível, que abre session nova a
  cada spawn em worktree reusado); `session_shutdown` = clean exit, SEM
  restart e SEM resurrect no boot (transient ≠ pin). Requer o supervisor
  rodando — sem ele o spawn falha com erro acionável (não cai para
  terminal). O `model` viaja no op `start_transient` (validado por
  `SAFE_MODEL_TOKEN` na superfície; a pipe é user-local).
- **Kill-switch**: `allow_remote_session_control: false` no
  `<cwd>/.pi/remote-pi/config.json` do alvo recusa envelopes com erro tipado.
  Default LIGADO (decisão 2026-11-08: mesh ungated — qualquer peer já pode
  steer outro via mensagens comuns; controle de sessão não adiciona atacante).
- **`session_shutdown` (plan/166)**: shutdown gracioso. O `action_ok` sai
  ANTES de qualquer teardown (o sink responde sincronamente; só então o
  `_goIdle("shutdown")` avisa os apps e fecha a relay). Se a sessão do alvo
  está ocupada, o op é ACEITO com `defer_if_busy` — `ctx.shutdown()` já
  adia até o turno corrente settles (self-shutdown via tool roda dentro do
  próprio tool call, então isso é o caminho normal). O path do app Quit
  mantém a recusa estrita (flag ausente) — semântica inalterada.
- `thinking_set` fica FORA do vocabulário da mesh por escopo (app-only).
- Wire shapes: `RpControlRequest` / `RpControlResult` / `SessionActionMessage`
  em `pi-extension/src/protocol/types.ts`.

Detalhes em `plan/161-agent-session-control.md`.

---

## Pending-ask fanout (plan/170)

O app mantém UMA conexão que troca de sala (`switchRoom`) — a sala `device`
é o canal home-base sempre vivo (Home/Projects). Um `ask_user` aberto numa
sessão cuja sala o app NÃO está ouvindo não tinha caminho de entrega: nem
frame vivo, nem replay de resume (synca só a sala aberta), nem notificação.
Resultado: sheet nunca aparecia e o chat travava até alguém responder no
desktop (evidência: wedge de 6h em 2026-11-22/23).

Fluxo (best-effort por contrato — o ask em si nunca depende do fanout):

```
pi-ask :started (sessão X)
  → bridge hook onFlowLifecycle
  → $rp_control {op:"ask_notice", open:true, room_id:<sala de X>, flow_id, title?, question_count?}
     via UDS mesh peer.request("device", …, 5s)
  → device daemon valida (sala device + kill-switch + campos) e faz
     _broadcastToActive do frame abaixo na sala `device` (jorna + stamp)
  → app: notificação + badge no tile da sessão X
  → tap abre o chat → session_sync → pendingRequests (plan/100/129) → sheet
```

### Wire — ServerMessage `pending_ask` (só na sala `device`)

```json
{
  "type": "pending_ask",
  "room_id": "<sala da sessão que perguntou>",
  "flow_id": "tool:tc_7",
  "open": true,
  "title": "Direction",
  "question_count": 2,
  "ts": 1763892000000
}
```

- **HINT, nunca fonte da verdade**: o sheet continua vindo do replay de
  `session_sync` da própria sala da sessão. O frame só faz o app SABER que a
  pergunta existe.
- **Idempotente por `(room_id, flow_id)`**; `open:false` = flow resolvido/
  cancelado/expiarado (cancela notificação/badge). A ordenação (epoch, seq)
  do jornal garante que um clear antigo não vence um open novo no replay.
- **Trilha de auditoria (plan/171)**: o daemon do device registra cada
  desfecho no `ext-device.log` (`pending_ask out … seq=N recipients=K`,
  `ask_notice refused … reason="…"`); a sessão que perguntou registra no
  próprio `ext-<room>.log` (`ask_notice sent … seq=N`, `… refused`,
  `… failed`). O `rp_control_result` do `ask_notice` devolve o recibo
  (`seq`, `epoch`, `recipients`).
- **Limitações aceitas**: daemon do device apagado → sem fanout (o app já
  mostra o affordance plan/168); sessions sem pi-ask não emitem nada
  (bridge inerte — invariant plan/100 preservado).

Detalhes em `plan/170-pending-ask-device-fanout.md`.

---

## Carimbos de tempo nos frames do chat (plan/172)

O transcript não mostrava hora nenhuma. Pior: cada linha vivia em um relógio
diferente. Frame vivo não carrega tempo, então o app carimbava a CHEGADA com o
relógio do celular; histórico re-sincronizado usa o relógio do Pi. Com
desencontro entre os dois, uma resposta podia aparecer ANTES da pergunta. E
um `tool_request` re-sincronizado carrega o timestamp da mensagem do
assistente (início da resposta do LLM), não o início da execução: com tool
calls paralelas que rolam em sequência, a segunda aparecia minutos antes de
ter rodado de verdade.

Decisão (owner, 2026-11-24): **o Pi carimba seus frames**. O relógio do
celular é só o fallback para extensões antigas.

### Wire — campos opcionais (todos retrocompatíveis)

| Frame | Campo | Significado (relógio do Pi, epoch ms) |
|---|---|---|
| `user_input` / `user_message` | `ts` | quando o Pi ACEITOU o input |
| `agent_chunk` | `ts` | INÍCIO da resposta: timestamp da mensagem do assistente no SDK (igual em todo chunk de uma mesma mensagem LLM) |
| `tool_request` | `ts` | quando a tool COMEÇOU a executar (`tool_execution_start`) |
| `tool_request` | `reply_ts` | quando a resposta do LLM que emitiu a call começou; omitido sem mensagem do assistente em curso (pares sintéticos) |
| `tool_result` | `ts` | quando a tool TERMINOU (`tool_execution_end`) |
| `tool_result` | `duration_ms` | wall time de `execute()` (relógio monotônico); ausente quando a tool não rodou |
| `session_history` → `tool_result` | `duration_ms` | replay do `ToolResultMessage.durationMs` do SDK; ausente em sessões legadas |

```json
{"type":"tool_request","tool_call_id":"tc_7","tool":"Bash","args":{"command":"ls"},"ts":1763892007100,"reply_ts":1763892000000}
{"type":"tool_result","tool_call_id":"tc_7","result":"a.md\nb.md","ts":1763892013921,"duration_ms":6821}
```

### Semântica (receptor — app)

- **Um relógio por transcript.** O eco `user_message` com `ts` SUBSTITUI o
  horário otimista do envio (relógio do celular) pelo de aceite do Pi. Sem
  `ts`, a linha otimista fica com a hora do celular, como antes.
- **Linha de assistente = início da resposta.** O app carimba a linha com o
  `ts` do primeiro chunk; a re-sincronização traz o mesmo valor no
  `agent_message`. Vivo == replay.
- **Janela da tool**: `startedAt = ts` do request; `endedAt = ts` do result;
  `durationMs = duration_ms` (ou `endedAt − startedAt`). No replay:
  `startedAt = ts − duration_ms` do `tool_result`. Sessão legada sem
  `duration_ms` → início DESCONHECIDO (não empresta o horário da resposta,
  que pode ser minutos cedo demais).
- **Merge vivo ↔ replay nunca mistura relógios**: a janela é tomada como um
  CONJUNTO do lado que sabe mais (janela completa > mais campos > local).
- **Exibição**: usuário e assistente mostram `Tue 14:03:12` (dia da semana
  nos últimos 7 dias; `Tue 24 Nov 14:03:12` além disso), desligável em
  Settings. O card de tool expandido mostra duas linhas sob o comando:
  `reply Tue 14:03:05` e `ran Tue 14:03:12 → 14:03:19 · 6.8s` (em execução:
  `running since Tue 14:03:12 (6s)`, com contador vivo). A linha colapsada
  fica sem hora, como antes.

### Compatibilidade

| Extensão | App novo | App antigo |
|---|---|---|
| nova (plan/172) | um relógio; janela exata vivo e no replay | ignora os campos novos |
| antiga | chegada no relógio do celular (vivo), relógio do Pi (replay); sem `duration_ms` | inalterado |

Os dois lados são implantáveis de forma independente. `ts` de um evento
`tool_request` do histórico NÃO muda de significado (continua sendo o
início da resposta do LLM): o app o usa para ordenação de páginas e retenção.

Detalhes em `plan/172-message-timestamps.md`.

---

## Imagens (plan/30)

`user_message` aceita um anexo de imagem inline (uma por mensagem hoje),
opcional e retrocompatível — mensagem só-texto não muda no fio.

### Wire
ClientMessage `user_message` ganha `images?`:

```jsonc
{ "type": "user_message", "id": "msg-1", "text": "o que é isto?",
  "images": [{ "data": "<base64>", "mime": "image/jpeg" }] }
```

`WireImage = { data: string /* base64 */, mime: string }`. O echo ServerMessage
`user_message` (broadcast a todos os owners) também carrega `images`, pra cada
device renderizar o mesmo balão.

### Mapeamento pro modelo
O Pi monta o content multimodal do SDK na ordem **imagem(ns) → texto**:
`[{ type:"image", data, mimeType: mime }, { type:"text", text }]` →
`sendUserMessage(content)`. `mime` (wire) vira `mimeType` (SDK). Sem `images` →
`sendUserMessage(text)` (string), idêntico ao anterior.

### Capacidade do modelo
`WireModel` (em `models_list` / `current`) ganha `vision: boolean`, derivado de
`Model.input.includes("image")`. O app desabilita o anexo quando o modelo ativo
tem `vision:false`.

### Transporte
A imagem vai **inline** na `user_message` (base64), dentro do `ct` atual: no caminho App↔Pi ele pode ser encaminhado sem parse, mas é Base64 de JSON em claro, não ciphertext/E2E, e o operador do relay pode lê-lo. Custo: double-base64 (~+77%),
aceito nesta fatia por usar imagem comprimida (~150–400 KB). Histórico/
`session_sync` trafega os bytes (decisão #8). Canal binário fica pra Trilha 2.

---

## Imagens do agente (plan/114)

Direção oposta da plan/30: o **agente mostra ao usuário** uma imagem que está
no disco (no repo), em vez do app enviar uma foto. O agente chama a tool
`show_image({ path, caption? })`; a pi-extension lê/valida o arquivo (whitelist
`jpeg/png/webp/gif`, **teto bruto 4 MiB**), faz broadcast de um `agent_image`
ServerMessage com **inline base64** a todos os owners, e devolve ao modelo
**só metadados** (`{ shown, path, mime, width, height, bytes }`) — os bytes
**nunca** entram no contexto do modelo (mesma disciplina do plan/49). O app
renderiza um balão tappable que abre um viewer full-screen (pinch-zoom, salvar,
compartilhar).

### Wire
ServerMessage `agent_image` (broadcast ao vivo, **não** replayed via
`session_history`):

```jsonc
{ "type": "agent_image",
  "id": "img_<uuid>",
  "in_reply_to": "<turn-id ou \"\" se fora de turn>",
  "image": { "data": "<base64>", "mime": "image/png" },
  "path": "assets/diagram.png",
  "caption": "arquitetura v2",
  "width": 1920, "height": 1080 }
```

### Transporte
Mesmo `ct` opaco do plan/30; relay **inalterado**. Double-base64 (~+77%)
aceito pelo teto de 4 MiB. Sem resize server-side nem canal binário no MVP
(follow-ups: `sharp` + Trilha 2). Persistência é **local no app** (DB plan/31):
sobrevive a restart do app, mas não a re-sync depois de um wipe local (gap
vs decisão #8 do plan/30 — risco #2 do plan/114).

---

## Documentos do agente (plan/126)

Generalização do plan/114 além de imagens: o **agente mostra ao usuário** um
**documento** do disco — Markdown, texto/código, PDF, HTML com JavaScript,
diagrama **Mermaid** (plan/144) ou uma folha de **bass TAB** (`bass-tab-v1`,
plan/179).
O agente chama a tool `show_file({ path, caption?, kind?, allowNetwork? })`;
a pi-extension detecta o `kind` pela extensão (override via `kind=`), valida o
teto por tipo (**1 MiB** texto/markdown/html/mermaid, **20 MiB** PDF desde o
plan/158), confirma UTF-8
válido para os tipos textuais e devolve ao modelo **só metadados**
(`{ shown, kind, path, mime, bytes }`) — os bytes **nunca** entram no contexto
do modelo (mesma disciplina do plan/49/114).

**Transporte (duas versões no fio):**

- **plan/126 (legado)**: broadcast de um `agent_file` ServerMessage com
  **inline base64**. Extensions pré-158 emitem este frame; apps novos ainda o
  parseiam (compatibilidade retroativa).
- **plan/158 (atual)**: broadcast **metadata-only** de um `agent_file_ref`
  — os bytes viajam só quando o usuário abre/salva/compartilha, via
  `agent_file_fetch` / `agent_file_payload` (seção abaixo). PDFs grandes
  (até 20 MiB) não caberiam num frame de relay (cap ~4 MiB no `ct`); sem
  chunking, o cap útil do plan/126 era ~2,9 MiB de bytes brutos.

O app renderiza um balão (card)
tappable que abre o viewer certo conforme `kind` (Markdown / texto / PDF /
HTML+JS / Mermaid).

**Sandbox HTML+JS (decisão #12 do plan/126):** JS sempre roda. Por padrão a
rede é **bloqueada** — um `<meta Content-Security-Policy>` restritivo é
injetado no documento (`default-src 'none'; script-src 'unsafe-inline'
'unsafe-eval'; style-src 'unsafe-inline'; img/src/font/media `data:`/`blob:`;
`connect-src 'none'`), então scripts/estilos inline e `data:` rodam, mas
scripts/imagens/fonts remotos, `fetch`/XHR, websockets e iframes são
bloqueados. O `allowNetwork: true` (HTML-only) omite o CSP e libera a rede — o
app mostra um badge `JS · online` para o usuário saber do estado de confiança.

O viewer **Mermaid** (plan/144) renderiza a fonte do diagrama com uma cópia
**bundled** do `mermaid.min.js` (asset do app, ~2,7 MB), inline numa página
temporária com CSP restritivo (`default-src 'none'`, `connect-src 'none'`) —
renderiza **offline**, sem rede. O tema segue o brightness do app (`dark` /
`default`); pan/pinch-zoom é feito em página (pointer events + transform CSS),
erros de parse aparecem na própria página. `securityLevel: "strict"` (padrão)
mantém labels sanitizados.

### Bass TAB (plan/179)

Um `.json` cujo `format` é `bass-tab-v1` (transcrição de baixo) é detectado
e apresentado como folha de TAB interativa. A extension **preenche seu
_template_ vendido** (`vendor/tab-viewer/tab-viewer.template.html`, copiado do
repositório de música por `scripts/sync-tab-template.mjs`; nunca editado à mão)
com o documento — o `<` do JSON é escapado para `\u003c` dentro do elemento
`<script type="application/json">` — e registra o HTML preenchido no cache:
**o fetch devolve a página renderizada, não o JSON**.

O fio continua `kind: "html"` com um campo opcional novo, **`viewer: "tab"`**
(nunca um `kind` novo — apps velhos ignoram campos desconhecidos no decode, mas
um `kind` desconhecido degrada a tela): apps novos abrem o `TabViewer`
(ponte de gestos no lado Flutter → `window.tabPanBy` / `window.tabZoomBy` /
`window.tabFit`, toolbar de zoom, badge offline); apps velhos ignoram o campo
e abrem os MESMOS bytes no HtmlViewer comum — os botões −/+ da própria página
e o scroll nativo continuam funcionando. Sem negociação de versão.

### Wire
ServerMessage `agent_file` (broadcast ao vivo, **não** replayed via
`session_history`; **legado — só extensions pré-158**):

```jsonc
{ "type": "agent_file",
  "id": "doc_<uuid>",
  "in_reply_to": "<turn-id ou \"\" se fora de turn>",
  "kind": "markdown",               // markdown | text | pdf | html | mermaid
  "data": "<base64 bytes>",
  "mime": "text/markdown",          // original mime p/ display/save
  "path": "plan/126-agent-document-viewers.md",
  "caption": "o plano",
  "size": 12345,
  "allow_network": false }          // só relevante p/ html
```

### Transporte
Mesmo `ct` opaco do plan/30/114; relay **inalterado**. Double-base64 (~+77%)
aceito pelos tetos (1 MiB / 10 MiB). Persistência **local no app** (DB plan/31):
sobrevive a restart, não a re-sync pós-wipe (mesmo gap do plan/114). Detecção
de `kind` por extensão (md/markdown, txt/json/yaml/dart/ts/py/... code,
html/htm/xhtml, pdf, mmd/mermaid, além de dotfiles comuns como `.env`/`.gitignore`/`.editorconfig`).
A detecção é **somente por extensão** no MVP — **sem** checagem de magic bytes;
um PDF truncado/corrupt é aceito pelo `.pdf` e renderiza um erro no viewer (mais
útil que recusar). O agente pode forçar o `kind=` quando a extensão não bastar.

---

## Transferência de arquivos PC→Telefone (plan/158)

O `show_file` deixa de carregar bytes: a extension registra o arquivo num
**ledger** (sidecar JSONL por sessão) e anuncia **apenas metadados**. O app
mostra um card de referência e puxa os bytes sob demanda — quando o usuário
abre, salva ou compartilha. Por quê: um PDF de 12 MiB nunca coube num frame
do relay (cap ~4 MiB no `ct`, ~+77% de double-base64), e 95% dos arquivos
empurrados nunca são abertos — embalar bytes antecipadamente é custo puro.

### Wire — anúncio (pi-extension → app)

```jsonc
{ "type": "agent_file_ref",
  "id": "file_<uuid>",              // == file_id (dedupe natural)
  "in_reply_to": "<turn-id ou \"\" >",
  "file_id": "file_<uuid>",
  "ts": 1730000000000,
  "kind": "pdf",                    // markdown | text | pdf | html | mermaid
  "viewer": "tab",                  // plan/179, opcional, só "tab": a página
                                    // html é uma folha de TAB (bass-tab-v1)
  "mime": "application/pdf",
  "name": "relatorio.pdf",          // basename para display/save
  "bytes": 12582912,                // tamanho declarado (progress bar)
  "caption": "o relatório",         // opcional
  "allow_network": false }          // só html
```

Sem `data` — nenhum byte no fio. Replay de history usa o MESMO shape como
evento `{ type: "agent_file_ref", ts, ... }` (sem `id`), mergeado na página
certa pelo `ts` (bounds `[slots[start].ts, slots[end].ts)`, página mais antiga
com lower bound −∞). O ledger (sidecar `<session>.files.jsonl` ao lado do
transcript, ou `<sessionsRoot>/<cwd>/.pending.files.jsonl`) guarda apenas
`{fileId, kind, mime, name, bytes, caption?, allowNetwork?, viewer?, path,
mtimeMs, ts}` — **sem sha256, sem bytes**. Um push TAB (plan/179) registra
`kind: "html"`, `viewer: "tab"`, `mime: "text/html"` e `absPath` = o arquivo de
cache preenchido (`tab-<uuid>.html`).

### Wire — fetch sob demanda (app → pi-extension → app)

```jsonc
// app → Pi (janela = 1: o próximo pedido só sai depois do chunk anterior
// anexado; offset retomável — a extension relê do disco, stateless)
{ "type": "agent_file_fetch", "id": "req_<uuid>",
  "file_id": "file_<uuid>", "offset": 1048576 }

// Pi → app (chunk de 1 MiB RAW ≈ 1,4 MiB base64, cabe no ct de 4 MiB)
{ "type": "agent_file_payload", "in_reply_to": "req_<uuid>",
  "file_id": "file_<uuid>", "offset": 1048576, "total": 12582912,
  "data": "<base64 slice>", "more": true }

// Pi → app (recusa/aborta)
{ "type": "agent_file_error", "in_reply_to": "req_<uuid>",
  "file_id": "file_<uuid>", "code": "gone" }
```

Códigos de erro e o que o app faz:

- **`not_found`**: fileId desconhecido → card inerte "no longer on the Pi".
- **`gone`**: arquivo apagado do repo → idem, card inerte.
- **`changed`**: mtime/tamanho mudou desde o anúncio → card de aviso;
  tap refaz o fetch e recebe a versão atual.
- **`busy`**: outro fetch em andamento na extension → auto-retry 1,5 s
  (uma vez); segundo `busy` vira falha visível com retry manual.

Resiliência no app (SyncService): watchdog de 10 s por chunk re-pede o
MESMO offset (até 3 tentativas); chunks duplicados/fora de ordem são
descartados (o offset esperado é o juiz). Bytes **não são persistidos**
— a história fica metadata-only; o resultado vive só em memória
(viewer / Save / Share).

### Save e Share (app)

- **Save**: platform channel `ch.pungitore.piper/files` → `saveToDownloads`
  (MediaStore Downloads, minSdk 34, sem permissão; nomes duplicados são
  dedupados pelo sistema). Toast confirma com o nome gravado.
- **Share**: `share_plus` direto da memória (sem temp file), como no viewer
  de imagens.

### Compatibilidade (matriz de versões mistas)

| extension | app | resultado |
|---|---|---|
| nova | nova | refs metadata-only + fetch chunked (caminho feliz) |
| nova | velha | app velho não conhece `agent_file_ref` → o frame cai no catch-and-log do decode: o card não aparece; a extension ainda reporta `shown:true` se havia owner conectado (não distingue versão do app) — limitação declarada |
| velha | nova | app novo parseia `agent_file` inline legado normalmente (bytes direto no viewer, sem fetch) |
| history | velha | página de `session_history` contendo um evento `agent_file_ref` falha o decode INTEIRO (o throw do evento derruba o `SessionHistory.fromJson`) → app velho perde a página inteira no re-sync e registra o erro. Custa linhas de transcript no app velho; o app novo não é afetado |

Matriz extra do hint TAB (plan/179) — o `viewer` é um campo NOVO e OPCIONAL num
frame que ambos já conhecem, então nenhuma combinação quebra:

| extension | app | resultado |
|---|---|---|
| nova (tab) | nova | balão "Bass TAB" → TabViewer (ponte de gestos + toolbar) |
| nova (tab) | velha | campo `viewer` ignorado → balão HTML comum; o HtmlViewer abre a página preenchida (botões −/+ e scroll da própria página funcionam) |
| velha | nova | sem campo `viewer` → HtmlViewer como hoje |
| history | qualquer | refs replayam com `viewer` quando presente; ausente/valor desconhecido = html comum |

Notas:

- O cap PDF subiu **10 MiB → 20 MiB** (decisão do usuário #6); os testes/DoD
  usam um PDF de 12 MiB para provar que passou do cap antigo.
- `show_image` (plan/114) segue inline — o drop do relay em >4 MiB é
  limitação conhecida fora do escopo do 158.

---

## Mensagem enfileirada durante turn ativo

Fila curta **Pi-side, em memória**, de propriedade do Android: enquanto há turn
ativo, o app pode guardar próximos prompts textuais de follow-up. A
Pi-extension drena um item quando o turn atual acaba. Não é fila offline do
relay; restart perde o estado.

### Wire

```jsonc
// app → Pi-extension
{ "type": "queued_message_set", "id": "msg-2", "text": "próximo prompt" }
{ "type": "queued_message_clear", "id": "clear-1", "target_id": "msg-2" }
{ "type": "queued_message_clear", "id": "clear-all" }

// Pi-extension → app(s)
{
  "type": "queued_message_state",
  "id": "msg-2",
  "text": "próximo prompt",
  "items": [
    { "id": "msg-2", "text": "próximo prompt", "editable": true, "created_at": 1782250000000 }
  ]
}
{ "type": "queued_message_state", "items": [] } // vazio
```

### Semântica

- `queued_message_set`: cria/substitui uma pendência textual Android-owned. `id`
  vira o id do `user_message` drenado.
- `queued_message_clear.target_id`: cancela um item. Sem `target_id`, cancela
  todos os itens Android-owned (compat com o antigo clear de slot único).
- Enquanto o Pi está ocupado, cada mudança broadcasta o estado completo para
  todos os owners conectados.
- Se `queued_message_set` chega quando o Pi já está idle, a extensão drena
  imediatamente como `user_message` normal e broadcasta estado vazio, para não
  deixar item preso esperando um turn futuro.
- Drain: quando `currentTurnId == null`, `working != true` e não há compaction
  ativa, remove um item, broadcasta `queued_message_state`, faz handoff para o
  SDK, e só então ecoa `user_message` normal para todos os owners.
- `session_sync`: envia o `queued_message_state` atual antes do histórico.
- Só texto. `images` seguem apenas no `user_message` imediato.
- Filas internas do Pi/TUI não são expostas/editáveis neste MVP: a extension API
  não fornece ids estáveis nem mutação segura dessa fila.
- Relay inalterado; não há E2E e o operador do relay pode ler o conteúdo atual.

### Stop devolve o que estava na fila (`queued_returned`) — plan/189

Um follow-up (`streaming_behavior: "followUp"`) enquanto o turn roda, e uma
mensagem aceita durante uma compaction manual, são **ecoadas** como
`user_message` no ato, mas só chegam ao SDK depois. Se o usuário pressiona
Stop nesse intervalo, a extension não as executa: o `cancel` aborta o turn,
esvazia essas duas filas e avisa os owners.

```json
{
  "type": "queued_returned",
  "reason": "stopped",
  "items": [
    { "id": "m1", "text": "olha isto", "images": [{ "data": "<base64>", "mime": "image/png" }] },
    { "id": "m2", "text": "e depois isto" }
  ]
}
```

- Enviado em broadcast depois do `cancelled`, só quando há itens. `items` na
  ordem da fila (follow-ups primeiro, depois os retidos pela compaction).
- App: tira do transcript o balão de cada `id`; um item com `images` volta ao
  composer como anexo `notDelivered` (motivo: parado). O texto puro some.
- Aditivo: um app sem este tipo o ignora (`UnsupportedTypeException`, logada);
  o balão fica no transcript, como antes. Uma extension sem este tipo não o
  envia, e o app segue como antes.
- Um relay que cai **não** apaga esses follow-ups: o fim do turn ainda os
  entrega.

---

## Reconciliação de turn (`agent_done.text`) — 2026-08-22

Fallback de reconciliação para a classe de bug "a resposta final não
renderiza": o texto final do turn vive só no buffer de streaming in-memory do
app até o `agent_done`, então qualquer perda de frames na cauda perde a
resposta visível.

### Wire

`agent_done` ganha `text?` opcional (retrocompatível — builds antigos ignora,
builds antigos da extension nunca envia):

```jsonc
{ "type": "agent_done", "in_reply_to": "<turn-id>",
  "text": "<texto ACUMULADO do turn inteiro>" }  // omitido em turn só-tool
```

`text` é o mesmo acumulador per-turn que o daemon usa para replay de attach
meio-do-turn (`_turnText`) — a concatenação de TODOS os `agent_chunk`
despachados no turn (texto antes e depois de tools).

### Semântica (receptor — app)

Regra conservadora de cauda: o app acumula localmente cada delta recebido
para o turn; no `agent_done`, se `text` for uma **extensão de prefixo
estrita** do acumulado local, o sufixo faltante vira uma nova linha
assistant. Qualquer divergência (sem chunks vistos no processo — ex. restart
meio-do-turn; texto mais curto; não-prefixo) é ignorada — `session_sync`
continua sendo a fonte de verdade do replay completo. Isso garante que o
fallback nunca fabrica/duplica linhas, só fecha buracos de cauda.

### Relay

Inalterado (payload opaco no `ct`). Relacionado: o relay agora **suprime**
re-broadcasts idênticos de `room_meta_updated` (patch que reescreve os
valores que a sala já tinha é absorvido silenciosamente) — reduz o firehose
de controle que ampliava o churn de reconexão do phone.

---

## UnifiedPush registration and wake events — 2026-10-29 (plan 153)

Balanced mode uses authenticated control frames for optional UnifiedPush wake. Older clients never send these frames and keep their existing behavior.

### Control frames

- `push_config_request` → `push_config` with `enabled` and, when available, `vapid_public_key`. Disabled responses carry a stable `error_code`.
- `push_register` carries `registration_id`, `device_id`, `endpoint`, `p256dh`, `auth`, `temporary`, desired `peers`, and `completion_rooms` (`{peer, room}` entries). The relay answers `push_register_ok` with `state: pending|validated`.
- `push_validate` carries `registration_id` and the short-lived validation `token`. Success returns `push_validate_ok` with `state: validated`.
- `push_unregister` removes the registration and returns `push_unregister_ok`.
- Failures use `push_error` with an optional `registration_id`, a stable `code`, and a non-secret human summary.

Endpoint and key material may be uploaded only over an authenticated confidentiality-protected path: `wss`, loopback, or the recognized protected VPN transport. Endpoint or key changes require a new push-token validation round trip. Filter-only updates preserve an already validated endpoint.

### Wake payloads

Web Push carries small versioned JSON events: `run_started`, `run_finished`, `run_done`, `waiting_started`, `waiting_cleared`, and the separate `push_validate` validation message. Wake events identify only `event_id`, `peer`, `room`, and timestamps; `run_done` also carries `ended_at` when present.

Payloads contain no session title, prompt, cwd, agent output, code, image, arbitrary notification text, or chat content. The app drops undecrypted, oversized, malformed, unknown, or unauthorized messages.

Push is best-effort wake, never the stream or source of truth. Reconnect plus full synchronization repairs missed and duplicated events. Distributor `MESSAGE_ACK` confirms only distributor-to-connector reception, not relay delivery, Dart processing, or reconnection.

The relay emits actual room-meta transitions before the empty-live-subscriber return. It revalidates desired peers before delivery, bounds queue/retry work, marks 404/410 endpoints stale, and applies HTTPS/DNS/IP SSRF restrictions. Private push servers require an explicit endpoint allowlist.

## Marcador de fim de run (`meta.run_done`) — 2026-08-27 (plano 132)

Notificação local de conclusão de tarefa no app: o usuário liga um toggle
por sessão (long-press no tile da Home) e recebe um banner do sistema quando
o **run do agente** (não o LLM call) termina com o app em background.

### Wire

A extension emite no `agent_end` — **uma vez por run**, nunca por LLM call
(`turn_end` pulsa a cada chamada e buzinaria durante o trabalho):

```jsonc
// extension → relay (control)
{ "type": "room_meta_update", "room_id": "<room>",
  "meta": { "run_done": { "turn_id": "<id|null>", "ended_at": 1735689600000 } } }

// relay → apps inscritos (broadcast)
{ "type": "room_meta_updated", "peer": "<epk>", "room_id": "<room>",
  "meta": { "run_done": { "turn_id": "<id|null>", "ended_at": 1735689600000 } } }
```

### Semântica

- `turn_id` **null** = run iniciada fora do app (terminal do PC / RPC) —
  continua notificando (o caso "deixei rodando no PC e saí").
- **Broadcast-only no relay**: `run_done` NÃO é persistido no `RoomMeta`, NÃO
  viaja em `room_announced`, e sua presença **força o broadcast** mesmo com
  estado inalterado (o marcador é um evento, não estado; o suppression de
  frames idênticos não se aplica — cada `ended_at` é único por run).
  Consequência: um app que reconecta **nunca** vê um marcador velho — replay
  de marcador dispararia notificação dupla.
- Relay antigo (pré-131) derruba a chave desconhecida silenciosamente: sem
  notificação, resto inalterado (degradação graciosa, sem negociação de
  versão).
- O app deduplica de qualquer forma por `(peer, room) → ended_at` (defensivo
  contra qualquer re-broadcast futuro) e só notifica: toggle ligado + app em
  background + permissão concedida. O banner carrega nome da sessão + texto
genérico — **nunca conteúdo de mensagem**.
- Firebase-free mantido (`00-decisions.md`): a notificação é **local**,
disparada pela conexão viva que o foreground service do plano 103 mantém. Não
é push; se o processo foi morto pelo Android, o usuário vê o resultado ao
abrir o app (sync normal).

---

## Estado "esperando input" (`meta.waiting_for_input`) — 2026-08-30 (plano 134)

Pi 0.84.4 emite `ui_prompt_start`/`ui_prompt_end` sempre que entra/sai de um
**prompt bloqueante de `ctx.ui`** — `confirm`/`select`/`input`/`editor`/
`custom` de **qualquer extensão** (pi-ask incluído). Sem esse estado, o
celular mostra o spinner de "working" enquanto o agente na verdade está
**bloqueado esperando o humano** — e o único sinal de que caminhar até o
terminal (ou abrir o app) é a ação destravadora é… nenhum.

### Wire

```jsonc
// extension → relay (control), no ui_prompt_start / ui_prompt_end
{ "type": "room_meta_update", "room_id": "<room>",
  "meta": { "waiting_for_input": true } }

// relay → apps inscritos (broadcast) — sempre serializado, default false
{ "type": "room_meta_updated", "peer": "<epk>", "room_id": "<room>",
  "meta": { "working": true, "waiting_for_input": true } }
```

### Semântica

- **Independente de `working`**: durante o prompt o turno segue "aberto"
pela ótica do `turn_start` — a extension NÃO toca `working` aqui. O app deriva
o tri-estado de exibição: `waiting_for_input ? esperando : (working ?
trabalhando : ocioso)` (âmbar vence azul).
- **Estado persistido** (como `working`, ao contrário de `run_done`): viaja no
`hello`/`room_announced`/snapshot `rooms`, merge-patch ausente preserva. Um
app que abre de novo renderiza o badge sem esperar transição.
- **Notificação só na transição** working→waiting (nunca em replay de
app-open: announce/snapshot não emitem evento de transição no app). Texto
genérico "Pi is waiting for input at the terminal" — o único sinal para
prompts estranhos (sem sheet). **Dedupe**: quando o prompt é um fluxo pi-ask
cujo sheet de resposta já está aberto no app, o sheet É o sinal — o banner
genérico é suprimido.
- **Defensivo na extension**: `agent_end`, rebind de `session_start` e
`_goIdle` limpam um `true` órfão (os caminhos de abort são os arriscados
para um `ui_prompt_end` perdido).
- Cockpit (RPC, sem relay): o stream JSONL do `pi --mode rpc` **não**
encaminha os eventos `ui_prompt_start/end` (são eventos do
ExtensionRunner, não do AgentSession — verificado empiricamente no pi
0.84.4). A extensão remote-pi espelha a transição como custom message
`remote-pi:ui-prompt` (`message_start` role=custom,
`details: {waiting, kind?, title?}`, `display:false` — o mesmo canal do
`remote-pi:relay-state`), que o Cockpit mapeia para o mesmo tri-estado do
badge âmbar na aba. O mapeamento direto dos eventos crus fica como
forward-compat.
- Relay antigo derruba a chave silenciosamente; app antigo ignora —
degradação graciosa nos dois sentidos.

### Reforço plano/137 (2026-08-30)

O sinal também nasce de uma **segunda fonte**: a extension publica
`waiting_for_input = true` enquanto o bridge do pi-ask tem **fluxos ativos**
(aresta vazio↔não-vazio). O flag publicado é o **OU lógico** das duas fontes
(eventos `ui_prompt_*` do SDK + fluxos do bridge), mantidas como booleans
separados para que a borda de queda de uma não apague o prompt ainda aberto
da outra. Isso cobre pis < 0.84.4 (sem eventos) e dobra a robustez do caso
mais comum (ask_user) — belt-and-suspenders.

---

## Falha do provedor (`meta.provider_error`) — 2026-10-27

Uma falha da API do LLM, como um rate limit 429, também é estado da sessão.
Assim a Home mostra o problema sem depender do chat aberto ou de um owner
conectado no momento da falha.

### Wire

```jsonc
// extension → relay, após assistant.stopReason === "error"
{ "type": "room_meta_update", "room_id": "<room>",
  "meta": { "provider_error": true } }

// extension → relay, no início do próximo turno ou sessão
{ "type": "room_meta_update", "room_id": "<room>",
  "meta": { "provider_error": false } }
```

### Semântica

- **Estado persistido no relay**: viaja em `hello`, `room_announced`, snapshot
  `rooms` e republicação após reconnect. Merge-patch ausente preserva o valor;
  o relay sempre serializa o boolean no broadcast pós-patch.
- **Limpeza na nova tentativa**: `turn_start` publica `working=true` e então
  limpa a falha anterior, fazendo a transição vermelho → azul sem flash verde.
  `session_start` também impede herdar o erro da sessão substituída.
- **Prioridade visual**: uma sala live com `provider_error=true` usa vermelho
  no border, tint e textos do slot/avatar. Vermelho vence waiting e working;
  sala offline continua cinza e reconnect continua âmbar.
- **Compatibilidade**: relay antigo derruba a chave desconhecida e app antigo
  a ignora. O evento de chat `error{code:"provider_error"}` permanece
  inalterado para mostrar a mensagem detalhada da API.

---

## NACK de rota (`route_error`) — 2026-08-30 (plano 137)

O relay **dropa silenciosamente** envelopes endereçados a um `(peer, room)`
sem conexão viva (churn normal de reconexão). Para o remetente APP isso era
um buraco negro: um steer para um Pi morto/fantasma girava `steering…`
para sempre, sem erro nenhum. O relay agora **NACKa**:

```jsonc
// relay → sender (control, sem ct)
{ "type": "route_error", "peer": "<dest-epk>", "room": "<dest-room>" }
```

- **Identifica o destino, não a mensagem**: o corpo é `ct` opaco — o relay
não conhece o id interno. O app correlaciona por recência do `(peer, room)`.
- **Rate-limit**: no máx. 1 NACK por `(dest, room)` por conexão a cada **5 s**
  (mesmo padrão do dedup de control-replies) — o churn de broadcasts
  pi→app durante reconexão do app não vira spam (a extension ignora o tipo
  desconhecido; só o app age sobre ele).
- **App**: `route_error` para a sala ativa → limpa os labels `steering…`, escreve
  um ⚠ "Not delivered — Pi is unreachable" e marca a presence do peer offline
  (o recheck periódico de snapshots auto-cura um falso offline).
- Compat: relay antigo não NACKa (comportamento anterior); app antigo
  dropa o control desconhecido.

---

## Mailbox de sala — 2026-09-13 (plano 141)

O `route_error` avisa o remetente, mas o envelope em si ainda era
**perdido** — se o celular estava offline quando a resposta do agente
chegou (app em background, VPN caiu, relay reiniciado), nada reenviava o
frame, e a cura dependia de o app re-sincronizar `session_sync` com uma
sessão/keeper viva. O relay agora mantém uma **mailbox por `(peer, room)`**:

- No forward-miss (sem conexão viva no destino), o envelope já reescrito é
  **armazenado** em vez de dropado (o `route_error` continua sendo emitido).
- Na próxima conexão **não-keeper** naquele `(peer, room)`, o backlog é
  **replayado primeiro, em ordem original**, antes de qualquer frame vivo —
  a entrega vira at-least-once para a janela recente, sem mudança alguma
  no app/extension (os frames chegam como envelopes normais; o dedup do
  app cuida de sobreposição com o `session_sync`).
- Conexões **keeper** (fallback de presença, plano 140) NUNCA drenam a
  mailbox — o backlog pertence ao dispositivo real.
- Limites: **100 frames por sala** (os mais antigos são evitados), **TTL
  72 h** (`REMOTEPI_MAILBOX_TTL_SECS`, `REMOTEPI_MAILBOX_MAX_FRAMES` para
  ajustar; 0 desativa). Evicção lazy + sweep no cadence do heartbeat.
  Memória fica limitada por sala; salas mortas simplesmente expiram.
- Compat: relays antigos dropam como antes; clientes antigos recebem o
  replay como se fosse tráfego vivo normal.

---

## Ledger de entrega (`seq`/`epoch` + journal) — 2026-10-21 (plano 145)

Os curadores anteriores eram todos **heurísticos** (timers, sinais indiretos):
qualquer perda que bloqueasse o turn (sheet de `ask_user` perdida) ou caísse
no RABO do stream (última resposta) era invisível para todos eles — o turn
bloqueado nunca emite `run_done`, e nenhum frame seguinte existe para revelar
o buraco. O ledger torna a perda **detectável** em vez de adivinhada.

### Wire

- Todo frame **broadcast para owners** sai de `_broadcastToActive` carimbado
  com `seq` (int monotônico por sala, começa em 1) e `epoch` (==
  `session_started_at` — o detector de restart que já existia).
- Respostas **unicast** (`session_history`, replays de `pendingRequests`,
  `pair_ok`, …) NUNCA são carimbadas: não são membros do stream.
- `session_history` ganha `current_seq`: o cursor da sala no instante do
  snapshot. O app re-basela para ele após o merge — fecha a corrida com
  frames transmitidos DURANTE o cômputo do sync.
- Novo ClientMessage `report_seq { id, seq, epoch }`: o app informa o último
  seq aplicado de forma contígua.
- Novo ServerMessage `sync_needed { reason: "epoch" | "overflow" }`: o
  journal não cobre o gap → o app cai para um `session_sync` completo.

### Extension (remetente)

- **Journal**: ring em memória com os últimos **2048** frames carimbados
  (`REMOTE_PI_JOURNAL_MAX` ajusta). Frames emitidos SEM ninguém conectado
  também entram — um app que anexa depois pode ser recuperado pelo journal.
- Em `report_seq`: replay unicast do range `(seq, roomSeq]`, em ordem, com os
  carimbos ORIGINAIS (replays, não novos membros). Gap mais antigo que o ring
  → `sync_needed("overflow")`; epoch diferente → `sync_needed("epoch")`.
  Bursts limitados a 1 a cada 2 s por canal (reports dentro da janela
  colapsam no mais recente).
- Restart/rebind da sessão re-carimba o epoch e reinicia o ledger (seq 1,
  journal vazio). `stop`/`start` do relay preserva (mesmo epoch).

### App (receptor)

- **Aplicação estritamente ordenada**: `seq <= cursor` → drop (dedup forte,
  cobre frames sem id como `agent_chunk`); `seq == cursor+1` → aplica e
  drena segurados; `seq > cursor+1` → segura (cap 64) e reporta o cursor.
- **Escape de 5 s**: se o replay não veio, aplica os segurados em ordem
  (pulando o buraco) e pede sync completo — chat congelado é pior que um
  chunk faltando.
- **Tail report**: a cada **15 s** com o chat aberto, o app re-reporta o
  cursor. É o ÚNICO curador do caso "turn bloqueado" — nenhum frame futuro
  existiria para revelar a perda (o caso do screenshot).
- **Card de recuperação state-driven**: `waiting_for_input` (room meta
  durável) && sem sheet aberto && online ⇒ card após 3 s — sem depender de
  ToolEvent no DB local (plan/137 era event-derivado; tool-start e sheet
  morrem juntos no mesmo flap).
- Sem carimbo (Pi pré-145) ⇒ o gate nem engata: degrada para os curadores
  heurísticos de sempre.

### Relay

`registry.forward` agora **remove o sender morto na primeira falha de send**
(o próximo forward já cai direto na mailbox em vez de tentar o canal morto
até o cleanup da task). Sem mudança de wire.

### Compat e ops

- App velho + Pi novo: chaves extras ignoradas (nunca reporta → nunca há
  replay). App novo + Pi velho: nada carimbado → heurísticas antigas.
- **Nota de ops**: sessões TUI longas mantêm a extensão carregada no boot.
  Depois de rebuildar `dist/`, reinicie essas sessões — senão elas seguem
  emitindo frames SEM carimbo e o app fica em modo heurístico sem avisar.

---

## Pareamento

QR code mostra Pi-pubkey + room hint + token de uso único.

1. App escaneia QR, conecta no relay como peer efêmero
2. App envia `pair_request` assinado com **Owner-sk** (prova autoridade)
3. Pi-extension valida assinatura, adiciona App-key na sua `peers.json` local
4. App adiciona Pi-pubkey no seu `mesh_versions` local + publica versão nova no relay
5. Pi-extension passa a aceitar mensagens daquele Owner

Múltiplos Owners podem parear o mesmo PC (concomitância — `peers.json` aceita N entries).

Detalhes em `plan/04-pairing.md`.

---

## Modelo de proteção (Trust Model)

### O que está protegido

- **Pareamento autenticado**: pair_request assinado pela Owner-sk; spoofing requer Owner-sk
- **WS pro relay sobre TLS**: ninguém na rota (ISP, NAT, MITM clássico) vê o tráfego em claro
- **Cross-PC checagem assinada**: o Relay só encaminha quando encontra um blob corretamente assinado que liste diretamente ambas as Pi-keys, sem transitividade. Isso não prova pareamento ou controle pelo Owner
- **Anti-spoof entre Pis**: broker aceita somente `from_pc` canônico autenticado que exista entre irmãos diretos e renderiza seu alias local
- **Anti-rollback de membership em processo**: versão monotônica + assinatura rejeita regressão durante a vida da instância. O floor da Extension reinicia com o processo; `issued_at` é informativo e memberships não expiram. Persistência anti-rollback entre reinícios não é implementada
- **Pi-secret protegida**: Keychain do sistema (macOS Keychain / libsecret Linux desktop / Credential Manager Windows). Atacante precisa contexto do user logado E unlock do Keychain
- **Owner-secret protegida**: iOS Keychain / Android Block Store, sincroniza via iCloud/Google account; recuperável trocando de device

### O que NÃO está protegido (declarado honestamente)

- **Relay vê plaintext do conteúdo atual**. TLS protege o trânsito, mas App↔Pi usa `ct` como Base64 de JSON em claro (pode ser encaminhado sem parse, não é ciphertext), e conteúdo Pi↔Pi, controle/routing/erros e membership assinada são parseados em memória pelo relay conforme necessário. Operador vê quem manda para quem e o conteúdo. Mitigação: **self-hosting** do relay (open source)
- **Não há E2E** entre app e pi-extension nem entre Pis cross-PC. **Não afirmamos E2E em copy nenhuma do produto**
- **Sem confidencialidade E2E, mas COM autenticidade de remetente end-to-end (security fix 2026-08 + follow-up PR #24)**: o envelope externo App↔Pi carrega `sig`/`sig2`/`ts` opcionais (dual-sign, follow-up PR #25: `sig` permanece v1 para destinatários legados; `sig2` é o v2 preferido; após um `sig2` verificado, frames v1-only desse peer são tratados como downgrade-strip e descartados). **v2** (corrente): `sig` = Ed25519(`"piper/inner/v2
<dest-pubkey>
<ts-ms>
<ct>`) com a MESMA chave do handshake WS do remetente — vincula o DESTINATÁRIO (frame assinado pro Pi A não verifica no Pi B do mesmo Owner) e carrega janela de frescor de 10 min (anti-replay, reforçada por dedup de `id` interno por LRU no receptor). **v1** (app 1.3.0, transição): Ed25519(`"piper/inner/v1
" + ct`), só vincula o remetente; aceito de peers ainda não ratchetados. O relay repassa `sig`/`ts` verbatim (não forja, não stripa — stripar ativa o drop de unsigned). Relay comprometido ainda LÊ tudo, mas não forja remetente nem redireciona comando entre Pis do mesmo Owner; replay morre na janela de `ts`/dedup
- **LAN dial padrão é `ws://` plaintext (plan/115)**: na mesma WLAN um sniffer lê todo o tráfego. O app agora exibe banner persistente "Insecure connection" enquanto Online por transporte não-confidencial (fix 2026-08); `https://`/loopback não o disparam
- **Headless Linux** (Docker, VPS sem D-Bus session): Pi-key cai pra arquivo `0600` em disco com warning loud. Atacante com acesso ao user pode ler. Recomenda-se GNOME Keyring / KWallet pra hardening real
- **Backup encriptado completo** (Time Machine, iCloud Drive criptografado etc) pode carregar a Keychain. Atacante precisa do user passphrase do backup
- **Clone detection ainda não implementado**: 2 PCs com mesma Pi-key (via cópia de arquivo headless ou comprometimento) podem coexistir no relay sem alerta. Em roadmap (plan/27 Wave E3)

### Threat model resumido

| Adversário | Capacidade | Protegido? |
|---|---|---|
| Network passive | Sniff TLS | ✅ Sim (cipher TLS) |
| Network active (MITM) | Sniff + inject | ✅ Assinatura `sig` end-to-end do remetente + ratchet pós-1º-sig (fix 2026-08); peers legados dependem de TLS/relay honesto |
| Operador do relay público | Lê tudo que passa, persiste | ⚠️ Parcial — LÊ (sem E2E), mas NÃO forja remetente pareado (`sig`); self-host continua a mitigação real |
| Outro peer autenticado no relay | Presence/rooms/metadata de peers arbitrários | ✅ Gated por mesh-membership igual ao `pi_envelope` (fix 2026-08) |
| Outro user no PC do alvo | Lê filesystem; conecta em sockets locais | ✅ Keychain user-bound + `~/.pi/piper` 0700 + sockets 0600 (fix 2026-08) |
| Atacante com root no PC do alvo | Memory dump, processo injection | ❌ Não (modelo de threat aceitável: root = jogo perdido) |
| Atacante com backup do disco | Restaura disco em outro Mac | ✅ Sim em macOS com FileVault on (recomendado) |
| Atacante que rouba só `peers.json` | Vê metadata pública (Owner-pubkeys + nicks) | Privacy issue, não impersonation |

---

## Failure modes

| Falha | Comportamento |
|---|---|
| Relay desconecta | pi-extension reconnect com backoff; agentes locais continuam falando entre si via UDS broker |
| Pi-B offline durante envio cross-PC | Sender recebe `timeout` com `transport_error: offline` imediatamente. Sem queue offline no relay |
| Nenhum blob corretamente assinado lista Pi-A e Pi-B diretamente | Sender recebe `denied` com `transport_error: not_authorized`; a checagem ocorre antes de presença |
| Owner revoga Pi-A da mesh | Pi-A detecta na próxima poll de mesh_versions, faz self-revoke, sai gracefully |
| WS Pi reconecta frequente (NAT timeout) | Relay dedupa peer_online emit (transição offline→online apenas); cliente dedupa snapshots idênticos |
| Relay crash | Tudo cross-PC para; agentes locais continuam funcionando (UDS) |

---

## Roadmap arquitetural (público)

Curto prazo:
- Wave E2: `chmod 0o600` em `peers.json` + atomic write
- Wave E3: detecção de clone server-side (alerta quando 2 WS mesma Pi-pubkey de IPs diferentes)

Médio prazo:
- **Wrappers de harness** (`remote-pi claude`, `remote-pi opencode`): outros agentes coding plugam no broker UDS local via wrapper, ganham mesh sem reimplementar protocolo
- E2E cifragem do payload (Curve25519 + ChaCha20-Poly1305 entre App ↔ Pi; opcional cross-PC)

Longo prazo:
- PC-to-PC direto via WebRTC/QUIC (relay vira fallback)
- HW-bound Pi-key opcional via Secure Enclave (Apple Silicon) / TPM (Linux/Windows)

---

## Histórico de sessão (`session_sync`) — plan/128

O histórico de chat é **durável**: a pi-extension serve o transcript
`.jsonl` que o próprio Pi grava em
`$PI_CODING_AGENT_DIR/sessions/<encode(cwd)>/<ts>_<uuid>.jsonl` (append-only,
uma linha por mensagem persistida: `{type:'message', message:{...}}`), e não
mais só o buffer em-RAM volátil. Assim um restart do processo Pi não zera o
histórico visto pelo celular. A app faz **merge append-only** (nunca substitui),
então offline/restart preserva o que já foi carregado.

### Wire — app → pi-extension

```jsonc
// Página mais recente (legado: omitir `limit`/`before`). Omitir `limit` faz o
// servidor servir seu default (alguns milhares — payload guard, não a janela
// de 30 antiga).
{ "type": "session_sync", "id": "<uuid>" }

// Paginação para trás: `before` é o cursor opaco devolvido no `next_before` da
// página anterior (`off:<byteOffset>` para eventos do arquivo,
// `ram:<bufIndex>` para a cauda em-RAM).
{ "type": "session_sync", "id": "<uuid>", "limit": 500, "before": "off:12345" }
```

### Wire — pi-extension → app

```jsonc
{ "type": "session_history", "in_reply_to": "<uuid>",
  "session_started_at": 1782000000000,
  "events": [ /* ≤ limit, oldest-first ao paginar para trás */ ],
  "eos": true,
  "truncated": true,            // alias de `has_more` (back-compat)
  "has_more": true,             // existem eventos mais antigos
  "next_before": "off:12345" }  // cursor da próxima página mais antiga;
                                 // ausente quando não há mais nada mais antigo
```

### Compatibilidade (retroativa)

- App novo + extensão velha: a app envia `before`; a extensão velha ignora e
devolve as N mais recentes (clamp de 30). A app faz merge (não wipe) e só não
consegue paginar para trás.
- App velha + extensão nova: ignora `has_more`/`next_before` e comporta-se como
hoje. `truncated` continua presente como alias.
- Detalhes e orçamento de performance: [`plan/128-durable-chat-history.md`](plan/128-durable-chat-history.md).

---

## Slot de sessão (`gh_ref` + `stats`) — 2026-10-24 (plano 149)

O avatar redondo da Home vira um **slot de informação**: referência GitHub
(PR/Issue) e contadores de atividade, online **e** offline (keeper).

### Wire

Três campos opacos novos em `room_meta` (a relay apenas repassa — mesmo
padrão de `context_usage`, plano 115):

```jsonc
// extension → relay (hello roomMeta e room_meta_update)
{ "gh_ref": {                       // ou null = limpar
    "pr":    { "number": 70, "url": "https://github.com/o/r/pull/70", "state": "OPEN" },
    "issue": { "number": 12, "url": "...", "state": null },
    "source": "manual" },           // manual | gh | chat
  "gh_suggestion": { "...": "..." },// source:"chat"; efêmero, nunca persistido no PC
  "stats": { "turns": 3, "user_msgs": 7 } }
```

Semântica de patch idêntica a `git`: chave ausente preserva; chave presente
com `null` limpa. O anúncio (`room_announced`, snapshot `rooms`) carrega o
valor atual; keeper republica a cópia durável do registro `rooms.json`.

### Regras da extension

- **Contadores**: `turns` incrementa no `agent_end`, `user_msgs` no
  `message_end` (role=user). Push **só na fronteira de turno** (throttle,
  igual a `working`). O registro `rooms.json` é a fonte durável (semeia os
  contadores no reconnect via `max(registry, atual)`).
- **Ingest de ref, três vias** com precedência `manual > gh > chat`:
  1. manual: `set_session_ref_request` do app (URL completa ou
     `owner/repo#123`; `#123` puro é rejeitado — ambíguo entre repos);
  2. `gh pr view --json number,url,state` no cadence do git refresh (60s);
     falha (sem binário/auth/repo) não muda nada e não gera erro;
  3. varredura de chat (user+assistant): URLs completas e `owner/repo#123`
     viram **sugestão** (`gh_suggestion`, source `chat`) — nunca escrita
     silenciosa. Aplicar ou limpar a ref descarta a sugestão pendente.
- `set_session_ref_request` roteia como plan/148: `room_id` == sala própria
  → aplica ao vivo (push + registro); outro `room_id` → escrita só no
  registro (cobre sessões offline; `cwd` opcional cria a entrada para salas
  nunca registradas, pré-plan/140). Resposta `set_session_ref_result`
  `{ ok, message? }`.

### App

- `RoomInfo` ganha `ghRef`/`ghSuggestion`/`stats` (leitura flat e aninhada
  em `meta`, has-flags no patch). Cache local (`PersistedRoom`) guarda
  `gh_ref` + `stats` — nunca a sugestão.
- Slot de 44px, 3 linhas mono: com ref `PR45`/`#12` + `T<n>` + `M<n>·unread`;
  sem ref: `T<n>` + `M<n>` + unread; desconhecido renderiza `·`; sem nada,
  cai no avatar de inicial legado. Toque na ref abre a URL.
- **Unread é local ao telefone**: marcador `lastReadSeq` por `(epk, roomId)`
  (box durável `read_markers`), unread = linhas da box de mensagens acima do
  marcador — nunca um contador (plano 111 devolve só 30 eventos; contadores
  derivados de sync seriam sistematicamente baixos).
- Sheet "Link Issue / PR" no menu long-press: sugestão em um toque, entrada
  manual, remover link. Dialog de cleanup (plan/148) mostra a ref e avisa
  quando a PR ligada ainda está aberta.

### Compatibilidade

Extensão velha: sem campos → slot cai no avatar. Relay velha: campos opacos
ignorados, nada quebra. App velha: ignora as chaves novas.

---

## Histórico guarda o id da mensagem do app (`origin_id`) — 2026-12-05 (plan/178)

O Pi ecoa uma `user_message` no aceite, com o id do app. A linha que o SDK
persiste logo depois só carrega o próprio timestamp, e o histórico a nomeia
por esse tempo (`sync_<ts>`). Nada ligava os dois. Um app que perdeu o eco
não conseguia saber pelo histórico se a mensagem tinha chegado, e uma
re-sincronização gravava a mesma mensagem duas vezes: uma linha sob o id do
eco, outra sob `sync_<ts>`.

### Wire

`session_history` → evento `user_input` ganha um campo **opcional**:

```jsonc
{ "ts": 1712345678901, "type": "user_input",
  "id": "sync_1712345678901", "origin_id": "msg-1", "text": "…" }
```

- `origin_id` é o id que o app mandou na `user_message`, o mesmo que o eco
  carrega.
- **Os ids não mudam.** `id` continua `sync_<ts>` e o `in_reply_to` do
  assistente continua apontando para ele (planos 128 e 145 intocados).
- Ausente para linha digitada no terminal ou vinda por RPC, e em todo Pi
  anterior ao plan/178. Só é anexado quando conhecido, então o caminho só
  texto segue byte-idêntico.

### Semântica (emissor — pi-extension)

- **Ligar por texto, nunca por fallback.** Cada mensagem do app aceita é
  anotada com seu texto, no eco. Quando o SDK persiste uma linha de usuário
  com esse texto, a ligação é feita, da mais antiga para a mais nova. Uma
  linha digitada no terminal nunca leva o id de um follow-up que ainda
  espera a vez: um id errado aqui confirmaria uma mensagem que não rodou.
- **Sobrevive a restart.** O histórico é reconstruído do arquivo de sessão
  depois de um restart, então a ligação vive em um arquivo próprio da
  extensão: `~/.pi/piper/message-origins.jsonl`, uma linha por mensagem, só
  id da sessão, tempo e id do app, sem texto. A chave é o **id da sessão**,
  conhecido desde o `session_start`. Não o arquivo da sessão: o SDK avisa
  as extensões sobre a linha ANTES de gravar o arquivo, então, para a
  primeira linha de uma sessão nova, ainda não há arquivo (0.10.8 perdia
  esse link). O nome do arquivo carrega esse id (`<ts>_<id>.jsonl`), por
  isso as linhas que a 0.10.8 gravou com o caminho do arquivo continuam
  valendo. O `session_started_at` não serve de chave: um restart o
  re-carimba no mesmo transcript.
- O arquivo de sessão do SDK é apenas lido. A extensão nunca o escreve.

### Compatibilidade

| pi-extension | app | Resultado |
|---|---|---|
| antiga | nova | Sem `origin_id`. Exatamente o comportamento de hoje. |
| nova | antiga | Campo desconhecido, ignorado. Linhas do histórico inalteradas. |
| nova | nova | Uma re-sincronização confirma a linha, com ou sem o eco. |

---
## Implementações de referência

- **Relay** (Rust, axum): [`relay/src/`](relay/src/)
- **Pi-extension** (Node/TS): [`pi-extension/src/`](pi-extension/src/)
- **App mobile** (Flutter): [`app/lib/`](app/lib/)
- **Planos arquiteturais**: [`plan/`](plan/) (especialmente `plan/03-protocol.md`, `plan/23-owner-key-sync.md`, `plan/24-mesh-membership.md`, `plan/25-pc-mesh-bootstrap.md`)

---

## Reportar problemas de segurança

[Definir canal] — por enquanto, abra issue marcando como `security` ou contate maintainers diretamente.
