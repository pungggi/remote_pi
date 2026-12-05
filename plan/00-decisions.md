# Decisões já tomadas

Este arquivo é um **registro** (não um plano executável). Lista decisões fechadas em conversa exploratória antes/durante o bootstrap. **Não revisite sem evidência forte de que a decisão estava errada** — proponha re-discutir como tarefa explícita, não silenciosamente.

Numeração `00-` é proposital: este arquivo carrega antes dos planos numerados quando alguém faz `ls plan/`.

---

## Origin / posicionamento

- **Alvo do produto**: ataque o [Pi coding agent](https://github.com/earendil-works/pi). Não Claude Code (já tem Remote Control oficial), não OpenCode (já tem 5+ apps mobile community), não Goose/Aider (mercado pequeno).
  - **Razão**: Pi é o concorrente open-source mais relevante do Claude Code, tem RPC + SDK públicos, e **nenhum app mobile dedicado existe** (só `TelePi` via Telegram).
- **Não copiar MuxAgent**: ele já cobre multi-harness comercial. Brigamos pelo nicho **Pi-only, open source, qualidade**.

## Arquitetura

| Decisão | Razão / nota |
|---|---|
| **Sem daemon no MVP** | Só a extensão `/remote-pi` ativa enquanto Pi roda. Refutamos daemon residente: complexidade alta, ganho moderado. Quando Pi fecha → mobile vê offline |
| **Extensão > wrapper** | Pi tem extension API (TypeScript runtime extensions). Happy fez wrapper só porque Claude Code é closed-source — Pi não precisa repetir isso |
| **Auto-start opcional** | Config `pi-remote.autostart=true` conecta no relay automaticamente quando Pi abre. Sem precisar digitar `/remote-pi` toda vez |
| **Relay stateless** | Sem persistência. Encaminha ciphertext entre dois peers identificados por pubkey. ~200 linhas de Rust |
| **Relay open-source + self-hostável** | Compromisso de credibilidade. Usuário paranoico roda o próprio. Não vira ponto único de comprometimento |

## Background / keep-alive (fechado 2026-07-27 — plano 103)

| Decisão | Razão / nota |
|---|---|
| **Keep-alive em background = Android foreground service** | Serviço nativo mínimo (`KeepAliveService`, tipo `dataSync`) atua como *priority anchor*: segura uma notificação persistente que eleva o processo inteiro a *foreground priority*, então o Android não congela o app em background e o isolate Dart raiz (ConnectionManager + WsTransport + pings de 25s) continua rodando — o WebSocket do relay sobrevive à troca de app. O serviço **não roda Dart**; só sustenta a prioridade de processo. Plano 103, commit `a8679d9` |
| **Firebase-free por escolha** | Nenhum projeto Google, nenhum serviço central de push, nenhuma dependência de wake de terceiros — consistente com o relay self-hosted + open-source. O foreground service resolve "ficar conectado ao trocar de app" sem push; push (FCM/APNs, plano 36) permanece **diferido e não adotado** |
| **Limites honestos aceitos** | `targetSdk=36` → Android 15/16 impõe o **teto de 6h** no tipo `dataSync` (depois o WS cai e reconecta no próximo foreground) + deep Doze limita rede. Isso é o **teto do Android**, não lacuna a fechar com outro plano: o backoff de retry + reconnect-on-resume recuperam sem perda de dados (relay resincroniza). Sobrevivência "infinita" em background não é perseguida |
| **Toggle no Settings, default ON** | `Preferences.keepAliveInBackground` (default `true`). Usuário pode desligar pra economizar bateria (comportamento = hoje: cai ao trocar de app). Android-only; no-op nas demais plataformas |
| **Notificação de conclusão = local, sobre o link vivo (fechado 2026-08-27, plano 132)** | Toggle por sessão (long-press no tile) + marcador `room_meta_update.meta.run_done` emitido no `agent_end` (uma vez por run), broadcast-only no relay (nunca persistido, nunca em `room_announced`). O app dispara notificação local quando backgrounded. Push/FCM (plano 36) permanece **diferido e não adotado** — sem Firebase; limites honestos (processo morto = sem banner; vê ao abrir o app) |
### Plan 153 addendum — Balanced + UnifiedPush (2026-10-29)

- **Balanced is opt-in**: active runs keep the FGS and relay socket connected. The app enters real connection sleep after five idle minutes. The default remains `whenCharging`, and legacy modes keep their behavior.
- **UnifiedPush is the scoped wake path**: new PC-started runs and waiting events can wake a sleeping Android app. Reconnect and full sync remain canonical; push payloads contain no prompt, output, title, cwd, or chat content.
- **Platform rules stay intact**: `dataSync` remains the service type, with a clean `onTimeout` stop and no FGS-type evasion or automatic restart loop.
- **FCM/APNs remain unadopted**: this decision supersedes earlier deferred-push notes only for Balanced/UnifiedPush. It adds no Firebase project, embedded FCM distributor, distributor implementation, or iOS push architecture.

### Android as a session host (closed 2026-11-24 — plan 173)

- **The phone is a host, not only a remote.** Sessions can run on the Android phone (Pi today, AGY after a spike) and are started from the Piper app like on a PC. Reason: the owner wants to work without the PC and to use the phone as an extra agent in the mesh.
- **Two choices per start: agent and place.** Pi or AGY, PC or phone. The app offers only what the chosen device reports it can start.
- **The app stays the standard UI; the terminal is on demand.** Chat happens in the Piper app. A tap opens the session's terminal on the phone (Termux). Reason: a text UI on a phone is the fallback, not the main surface, and it keeps working without any relay.
- **No AGY chat in the app for now.** AGY sessions started from the app are reached in their terminal. A full AGY chat view is its own later plan. Reason: it is a large, separate project and not needed to start and reach AGY.
- **Preferred hub, fallback hub (no relay federation).** The PC relay remains the preferred meeting point. The phone runs its own relay in Termux and uses it only while the PC relay is unreachable. Reason: the app holds one live relay connection and treats that relay's room snapshot as the live set; one active relay keeps that invariant and unifies the mesh whenever the PC is on. Accepted cost: phone sessions reconnect for a few seconds when the PC switches on or off.
- **Termux background execution is the accepted cost on Android.** Wake lock, Termux:Boot autostart and the one-time phantom-process and battery settings are documented prerequisites. Reason: the platform's limits are a ceiling, not a gap to code around (same stance as the 2026-07-27 keep-alive decision).
- **A model can be chosen when a session starts, for Pi and AGY.** The choice reuses the Quick actions model sheet with a list coming from the target device (`agy models` for AGY). It is optional: untouched, the session starts as before. The start model applies to that one session and never changes Pi's saved default. Switching the model of a running AGY session from the app is not planned (AGY has no channel to the app).

### Local LLM manager (closed 2026-12-04 — plan 177)

- **Drivers are latency and offline, not privacy or cost.** Reason: the manager must answer instantly and keep accepting commands with no network. A local model is the means, not the goal.
- **Not a resident model: a front desk plus a brain.** A **front desk** (rules, delegation queue, app actions, no LLM) is always on inside the app process. A **brain** (local LLM, Pi session in Termux with a llama.cpp provider) loads with the app. Reason: a 24/7 model fights Doze and the 6 h `dataSync` ceiling, and the front desk must survive the brain being dead.
- **Thin router: quote, don't think.** A delegation forwards the user's words verbatim plus metadata (repo, priority, queued-at). No model on the phone rewrites technical content. Reason: a 4B model paraphrasing an instruction is lossy compression of intent, and planning is the orchestrator's job.
- **Escalation ladder S1 → S2 → user.** S1 (rules plus tiny embeddings) runs **in the app** against the live peer inventory, because orchestrators come and go. Unsure goes to the brain; both unsure asks the user. Reason: routing is closed-world classification, not generation.
- **Hands over localhost, voice over the mesh.** The app exposes a token-gated `127.0.0.1` HTTP API for app control. The brain is a mesh peer and delegates with `agent_send` directly. Reason: on-device control must not round-trip through a relay, and the mesh already exists.
- **Day-one powers, and what stays out.** Queue management, status plus task ledger, session lifecycle, navigation. Settings changes and destructive operations (revoke pairing, delete history) are **not in the API at all**, not even behind a confirmation. Guardrails: whitelist, confirmation card (the `ask_user` pattern), audit trail.
- **Delegation queue.** Accepts whenever the app process lives. Stores the text verbatim; the **orchestrator** adapts on arrival with its own context. Keep until removed by the user or the orchestrator; nothing expires silently. Reason: the weak model never mutates the text, and nothing the user said vanishes.
- **Conversations stay in the orchestrator's room.** The manager room shows dispatch cards with deep links; it does not mirror the delegated conversation. The overlay is an entry point to the room, not a second chat. Reason: one live source of truth per conversation (plans 11/13/140/145).
- **Order: spike, front desk, brain.** A 1–2 day Termux benchmark on the Fold 4 comes first. Reason: on-device inference speed is the riskiest assumption and is cheap to test; the front desk ships value even if the model disappoints; the brain needs plan 173's Stages A and B on the device.
- **Personal-first.** A guided Termux bootstrap or a dedicated inference service is deferred until the manager becomes a public feature.
- **Delivery uses a send-only path to the room itself (option C; owner, 2026-12-05).** A queued delegation is sent to `(device, room)` on the existing socket without moving the user's active session, as a follow-up, so it queues behind a running turn instead of steering into it. Reason: it is the only option that keeps "delivery on reconnect" as decided. Switching the connection (A) moves what the user is looking at, and delivering only when the room is opened (B) weakens the offline story. Known limit, stated rather than hidden: one socket is bound to one paired device, so a row for another device waits until that device is the connected one.
- **A lost echo is settled by history that keeps the app's id (owner, 2026-12-05; plan 178).** The Pi remembers the id of each message it accepts and puts it on the row when history is served (`origin_id`, an optional field; ids unchanged). Reason: the phone cannot settle it alone, since the Pi names stored rows by time and forgets the id once the message leaves its queue. Of the three ways in plan 177 this is the root fix, and it also removes the twin user rows a re-sync creates today.

## Cockpit — motor de agente (fechado 2026-08-12 — plano 58)

| Decisão | Razão / nota |
|---|---|
| **`pi --mode rpc` DEPRECADO como motor do Cockpit** | ~~Cockpit spawna `pi --mode rpc` como motor do agente (plano 37, decisão B/C)~~ **revertido**. O Cockpit virou **terminal-first**: harnesses (Pi, Claude Code, Codex CLI) rodam como **programas de terminal** comuns, não via harness RPC. A flag `enableAgent` nasce **OFF** (terminal puro); o RPC era um acoplamento a mais sem ganho pro fluxo real |
| **Domínios estruturados = `cockpit-server`, não RPC** | Terminais/arquivos/git/databases (local via sidecar loopback, remoto via SSH) rodam no **`cockpit-server`** (Dart AOT, plano 58) — protocolo JSONL próprio, não o `pi --mode rpc`. Local-only (decisão B do plano 37) reaberto: o Cockpit alcança hosts remotos por SSH |
| ~~**Sem remoção imediata do código RPC**~~ | ~~Deprecação é de **direção**, não big-bang: o harness RPC (`lib/app/cockpit/data/rpc/`) e os docs (`docs/rpc-protocol.md`) seguem no repo enquanto houver quem os use; feature nova não deve depender de `pi --mode rpc`~~ |
| **Remoção do RPC no sync upstream (revisado 2026-10-25)** | Decisão explícita do usuário: o upstream removeu o harness em `58c4bdb0`/`17d5d0e5`, e o Cockpit terminal-first já não depende dele. O sync remove o código legado em vez de preservar os modify/delete conflicts. Isso não reativa RPC nem muda o domínio `cockpit-server` |

## Pareamento

| Decisão | Razão / nota |
|---|---|
| **Persistente, não efêmero** | Peers salvos em `~/.pi/remote/peers.json` (Mac) + Keychain/Keystore (mobile). Refutamos efêmero por sessão e efêmero por pareamento — UX hostil. Pair-once, reconnect-forever |
| **Sem conta no MVP** | QR só pareamento. Conta opcional fica pra v2 se aparecer demanda real (multi-device sync, recuperação) |
| **QR efêmero (60s, rotaciona)** | Janela curta reduz risco de foto/screenshot vazar. Token single-use |
| **Safety number opcional** | 6 emojis bilateral (estilo Signal), pra confirmar visualmente que pareamento não foi MITM |
| **Forward secrecy** | ECDH efêmero a cada reconexão. Chave de longo prazo (Curve25519) só pra autenticar identidade |
| **Identidade = pubkey** | Sem username. Auth no relay via challenge-response (relay assina nonce, peer responde com assinatura da pubkey privada) |
| **Lifetime do pareamento** | Até alguém revogar. ~~Comando `/remote-pi revoke <nome>`~~ Comando `/remote-pi revoke <shortid>` (8 chars do epk) + tab completion — fechado 2026-05-19 (plano 08 Q3) |
| **Revoke no app (fechado 2026-05-19, plano 08 Q4)** | Lista de peers em Settings com swipe-to-delete + modal de confirmação |
| **Sinalização cross-side ao revogar (fechado 2026-05-19, plano 08 Q5)** | Propagação implícita: lado revogado limpa storage local; outro lado detecta via `error{unknown_peer}` na próxima reconexão. Sem novo tipo `revoke_pair` no protocolo |

## Escopo de visibilidade

| Decisão | Razão / nota |
|---|---|
| ~~**Project scope via git root**~~ | ~~App pareado vê só sessões do projeto onde `/remote-pi` rodou. Detecção: subir a árvore procurando `.git`, `package.json`, `pyproject.toml`, `Cargo.toml`. Fallback: cwd exato~~ |
| ~~**Refutados**: cwd-exato (perde sessões da raiz quando entra `src/`) e Mac-inteiro (vaza projetos pessoais)~~ | |
| ~~**Pareamento global, vista por projeto**~~ | ~~Chave de longo prazo é por Mac (singleton). Lista de sessões filtra por project scope do Pi que tá rodando~~ |
| **Pareamento = 1 sessão (MVP)** | Revertido em 2026-05-18. Razão: enxugar MVP. QR gerado por `/remote-pi` é específico da sessão Pi corrente. App vê apenas essa sessão. Sem project scope, sem session manager, sem listagem multi-sessão por projeto. Multi-sessão volta a ser considerado em v2 (`plan/07-v2-multi-session.md` quando aparecer demanda real) |

## Multi-instância (vários Pi)

| Cenário | Comportamento |
|---|---|
| **App pareado com N Pis (fechado 2026-05-19, plano 08 Q1)** | Sim — `peers.json` (Mac) e Keychain (mobile) já são listas. App mostra todos em Settings com switcher. Só 1 ativo por vez no `ConnectionManager` |
| ~~**Pi pareado com N devices (fechado 2026-05-19, plano 08 Q2)**~~ | ~~Opção C: storage suporta N (`peers.json`), **mas só 1 device conectado simultaneamente** (`_peerChannel` é singleton). Outros pareados ficam dormentes. Modelo broadcast/multi-ativo cortado por complexidade~~ — **revisada 2026-05-23 (plan 23 Wave 2C)**: invariante "1 conn por `(peer, room)`" no relay relaxada pra broadcast. Devices com mesma Owner-key (plan 23) podem coexistir conectados e recebem a mesma mensagem do Pi. `_peerChannel` continua singleton no pi-ext porque o broadcast acontece no relay — pi-ext envia 1 envelope, relay distribui. Skip-sender via `from_conn_id` evita eco |
| **Start session offline = resume exato no terminal (fechado 2026-10-27 — plano 152)** | O registry do PC guarda o Pi session ID por room. Com ID, a ação abre um terminal no cwd original e executa `pi --session <id>`; sem ID (rooms antigas), ~~mantém o fallback headless~~ (revisado abaixo). Assim duas conversas no mesmo cwd não retomam a sessão errada. A ação continua apenas no long-press; tap da tile não muda |
| **Fallback Start session também visível (revisado 2026-10-27)** | Rooms antigas sem session ID abrem uma janela nova com `pi --continue`, em vez do RPC headless. A conversa mais recente do cwd continua sendo usada, mas o terminal fica visível como no resume exato. Motivo: BusinessCentral ficou online sem janela no PC |
| 2 terminais Pi na mesma pasta | Cada um gera QR próprio → 2 pareamentos independentes. Zero conflito (mantida — compatível com MVP 1-pareamento-1-sessão) |
| ~~Pi A pediu `switch_session X`, X está LIVE em Pi B~~ | ~~`AgentSessionRuntime.resume(X)` lança `SessionLockedError`. App mostra "em uso em outro terminal"~~ (revertida 2026-05-18: sem switch_session no MVP) |
| ~~Pi numa subpasta (`projeto-a/src`)~~ | ~~Resolve project root = `projeto-a/` via marcador → mesmo conjunto de sessões~~ (revertida 2026-05-18: sem project scope no MVP) |
| App listando pareamentos | Cada item = um pareamento ativo = uma sessão. Estado: **online** (Pi rodando) ou **offline** (Pi fechado/inalcançável). Sem "histórico", sem "em outro Pi", sem cores de estado multi-instância. |

## UI / produto

| Decisão | Razão / nota |
|---|---|
| ~~**Hierarquia Peer → Projeto → Sessão**~~ | ~~Não árvore como home. Inbox de approvals + sessões ativas + recentes~~ (revertida 2026-05-18) |
| **Hierarquia plana: Pareamento ↔ Sessão (1:1)** | Lista de pareamentos = lista de sessões. Sem camada de projeto. Substitui a hierarquia anterior. |
| ~~**Sessão histórica = read-only**~~ | ~~Tap abre histórico completo. Botão "Continuar essa sessão" dispara `switch_session` → vira active no Pi → libera write~~ (revertida 2026-05-18: sem conceito de sessão histórica no MVP) |
| ~~**Mobile pode ativar sessão histórica**~~ | ~~Não precisa o dev resumir no terminal. App envia `switch_session` e Pi process faz `AgentSessionRuntime.resume()`~~ (revertida 2026-05-18: sem switch_session no MVP) |
| ~~**Rename em 3 níveis**~~ | ~~Peer no Keychain (local), Projeto em `~/.pi/remote/projects.json` (sincroniza p/ outros celulares pareados), Sessão no metadata JSONL (sincroniza bidirecionalmente com a CLI)~~ (revertida 2026-05-18) |
| **Rename apenas do pareamento** | Local no Keychain/Keystore do mobile. Nome default = cwd onde o Pi rodou (ex: `remote_pi · feature/protocol`). Sem 3 níveis. |
| **Trabalho paralelo** | Emerge da arquitetura: N Pi processes pareados = N sessões no app. App mostra todas com swipe entre elas |
| **Switcher por gesto** | Recomendação UX: swipe da borda esquerda alterna entre últimos N pareamentos |

## Approval / segurança operacional

| Decisão | Razão / nota |
|---|---|
| **Sem push notification no MVP** | Cortado pra eliminar burocracia APNs ($99/ano cert), FCM SDK, push token mgmt. Reconexão = on-demand quando user abre app |
| ~~**Auto-approve read-only**~~ | ~~`Read`, `Glob`, `Grep` rodam sem prompt. Fluxo do agente não trava em coisa segura~~ Revogada 2026-05-19 (plano 10.2) |
| ~~**Approval obrigatório**~~ | ~~`Bash`, `Edit`, `Write` sempre param. App mostra diff/comando antes de aprovar~~ Revogada 2026-05-19 (plano 10.2) |
| ~~**Timeout default 60s**~~ | ~~`on_timeout=abort`. Conservador: se user não respondeu, não execute~~ Revogada 2026-05-19 (plano 10.2) |
| **Sistema de approval removido do pi-ext (fechado 2026-05-19, plano 10.2 revisado)** | Tool calls executam direto. Razão: SDK do Pi não tem campo nativo `requiresApproval` por tool, e nosso gate hardcoded (Bash/Edit/Write) forçava approval em TODAS as tools custom de packages, gerando ruído e não escalando. Quando o ecossistema Pi padronizar permissions, religar via plano futuro. App mantém infra dormante (`ToolRequest` type + approval card) pra forward-compat. `tool_result` continua sendo enviado pra transparência |
| **Quando push entrar (v2)** | Aditivo. Schema atual não muda. Relay decora `tool_request` com push fire (quando permissions voltarem) |

## Crypto / E2E (resumo — detalhe nos planos 04 e 06)

| Decisão | Razão / nota |
|---|---|
| **libsodium / Noise** | Curve25519 + ChaCha20-Poly1305. Pode ser Noise XX/IK (padrão WireGuard/WhatsApp) ou libsodium direto. **Não inventar protocolo** |
| ~~**Handshake = Noise XX (fechado 2026-05-18)**~~ | ~~Stack: Node usa `noise-protocol` (npm, low-level Noise puro); Dart usa `cryptography` (dint.dev, 309k downloads/sem) + Noise XX implementado seguindo spec literalmente em ~200 LOC; relay só faz challenge-response Ed25519 (`ed25519-dalek`), sem participar do Noise. Validação obrigatória via test vectors oficiais do Noise + roundtrip Node↔Dart no localhost. Razão: não há lib Noise XX madura pura Dart (`noise_protocol_framework` tem 69 dl/sem — risco demais pra cripto).~~ |
| **E2E removido no MVP (fechado 2026-05-19)** | Plano 06 executa rollback de Noise XX. Razão: handshake virou bottleneck depurativo (semanas perdidas em bugs entre Dart e Node), e relay é open-source + self-hostável — usuário paranoico roda o próprio em VPN/Tailscale. MVP roda sobre plaintext + Ed25519 auth + TLS no transporte. Re-ativar Noise é roadmap aditivo (plano 09 opcional), com pré-requisito de ferramental de debug (loopback test + wire dump). Trade-off explícito: operador do relay público vê conteúdo de mensagens — aceito pra MVP beta fechado. |
| **Pacote Dart de cripto (fechado 2026-05-18)** | `cryptography` (dint.dev). Tem X25519, ChaCha20-Poly1305, HKDF, Ed25519. ~~Híbrido platform-crypto + Dart fallback. Substitui `sodium_libs` que era pré-considerado.~~ Após rollback (2026-05-19) usado apenas pra Ed25519 (auth no relay). X25519/ChaCha/HKDF saem do app. |
| **Relay NUNCA decifra** | ~~Vê só `{ peer, ct, tamanho, timestamp }`. Logs proibidos de conter payload (mesmo cifrado)~~ Pós-rollback: relay continua opaco ao `ct` (nunca chama `JSON.parse(ct)`), mas `ct` é base64 do JSON em claro. Logs proibidos de incluir `ct` mesmo assim — princípio mantido. |
| **TLS 1.3 obrigatório** | Camada 1 (transporte). ~~E2E é camada 2. Defesa em profundidade~~ Pós-rollback: TLS é a ÚNICA camada de proteção contra MITM externo até E2E voltar (plano 09 opcional). Cert pinning no app vira mais importante. |
| **Cert pinning no app** | Bloqueia MITM via CA comprometida |
| **Sem quantum-safe** | Curve25519 cai contra computador quântico estável. Trocar pra Kyber quando virar problema real (não 2026) |
| **`ct` no MVP do protocolo (plano 03)** | É base64 do JSON em claro. ~~até o plano 04 ativar cifra real.~~ Permanente após plano 06 (rollback E2E). Permite religar Noise no futuro só trocando geração/parse do `ct` — shape do envelope intacto. |

## Modelo de ameaças — o que NÃO protegemos

Para ser honesto desde o início:

- **Mac comprometido** → atacante é o Pi. Fim de jogo
- **Celular comprometido** → atacante tem Keychain. Fim de jogo
- **Usuário aprovando comando malicioso** → sistema obedece. UI mostra diff, mas se você toca Aprovar sem ler, é problema seu
- **Análise de tráfego** → relay sabe tamanho/timing. ~~Não vaza conteúdo, mas vaza padrões ("Jacob ativo às 22h")~~ Pós-rollback E2E (plano 06): relay vê tamanho/timing **e conteúdo**. Mitigação: self-host trivial + roadmap pra religar E2E (plano 09 opcional)
- **Operador do relay público (pós-rollback E2E)** → vê todo conteúdo das mensagens (código, comandos shell, outputs). Aceito no MVP beta. Usuário sério deve self-hostar o relay (open-source, ~200 LOC Rust)
- **Quantum** → ver linha acima

## Processo / meta

| Princípio | Aplicação |
|---|---|
| **Não criar subagent antes de existir conteúdo** | Reviewers locais foram negados pra agora — só stubs nos subprojetos |
| **Não criar abstração antes de precisar** | YAGNI agressivo. Aplicado em: sem versionamento de protocolo, sem `--persist` flag no `/remote-pi`, sem recovery de pareamento |
| **Subagent só vale com 3 critérios** | Prompt rico + saída estruturada + contexto isolado. Senão é overhead |
| **CLAUDE.md silencioso sobre irmãos** | Persona vive no projeto. Único acoplamento aceitável: gatilho `[ORCH:<id>]` → lê `.orchestration/INSTRUCTIONS.md` |
| **Plan/ é cockpit do orquestrador** | Subagentes não navegam planos altos. Recebem tasks decompostas |

---

## Em aberto — não decidir sem motivo

Estas decisões foram **propositalmente adiadas**. Quando alguém quiser fechar, abrir discussão explícita.

| Item | Quando decidir |
|---|---|
| ~~State management Flutter (Riverpod / bloc / signals_flutter)~~ | ~~Quando 1ª feature do app exigir state compartilhado~~ — fechado 2026-05-18: `ViewModel<T>` custom (single-field emit) + `provider` + `auto_injector`. Infra já existe em `app/lib/ui/core/viewmodel/viewmodel.dart` e `app/lib/config/dependencies.dart`. Convenção: sealed states em `ui/<feature>/states/`, `_injector.addViewModel<T>(T.new)` no setup, `ViewmodelProvider<T>()` no router. |
| ~~Pacote libsodium pra Dart (`sodium_libs`, `cryptography`, outro)~~ | ~~Plano 04 (pareamento)~~ — fechado 2026-05-18: `cryptography` (dint.dev) |
| Onde hospedar o relay | Plano 06 |
| Versionamento de protocolo (`v` field) | Quando v2 do protocolo surgir e exigir migração |
| Conta de usuário opcional | Quando aparecer dor multi-device |
| Push notifications | v2, após MVP validado. **(2026-07-27)** Keep-alive em background já resolvido **separadamente** via foreground service (plano 103), Firebase-free — push só voltaria a importar pra *wake-after-kill*, que o fork não persegue |
| ~~Multi-relay / federação~~ | ~~Provavelmente nunca. Só se relay público virar gargalo~~ **fechado 2026-11-24 (plano 173)**: dois relays por Owner, **sem federação**. O relay do PC continua sendo o hub preferido; o relay do telefone (Termux) é o hub de fallback enquanto o PC está inalcançável. Detalhe em "Android as a session host" acima |
| Apps nativos (Swift/Kotlin) em vez de Flutter | Provavelmente nunca. Reconsiderar só se Flutter limitar features críticas (ex: integração profunda iOS Keychain). **Desktop: reconsiderado e mantido Flutter — decidido no plano 37, validado em produção (Cockpit 1.13.0; plano encerrado 2026-07-19)** |

---

## Distribuição (fechado 2026-06-12 — planos 43/44/45)

| Decisão | Razão / nota |
|---|---|
| **App mobile: distribuição DUPLA** | iOS = **App Store**; Android = **Play Store** (AAB) **+ APK direto** (`RemotePi.apk` em GitHub Release `app-v*`, ofertado na `/download` do site). A frase "não precisamos subir pras lojas" significava não *depender* delas — as lojas continuam canais. Artefatos store-ready verificados em `1.1.0+5` (IPA assinado Apple Distribution + AAB assinado release), build manual via agente do App; o CI cobre só o APK direto |
| **Cockpit (desktop): fora de lojas** | DMG notarizado (macOS) + EXE sem assinatura (Windows, SmartScreen documentado) + deb/rpm (Linux x64+arm64) via GitHub Release `cockpit-v*` |
| **Hospedagem de binários** | Assets de GitHub Releases (tags prefixadas por produto; monorepo ok como puro storage). VPS **sem SSH** → `rp-s3` serve só os `latest.json` por produto; usuário posiciona o manifest manualmente = **gate de publicação** |
| **Updates** | ~~Sem auto-update.~~ **(revisto 2026-06-27 — plano 47)**: Cockpit **macOS/Windows** ganham **self-update** via Sparkle/WinSparkle (pacote `auto_updater`): baixa em background, card "reiniciar p/ instalar", troca + relança. **Linux mantém notify manual.** Gate de publicação manual no rp-s3 **continua** (agora cobre também os `appcast-{macos,windows}.xml`). Site (`/download`) + card in-app dispensável (Cockpit e app Android) seguem lendo o `latest.json` como fallback / caminho do Linux+Android; card pode aparecer pra install de loja (sem detecção de origem) |

---

## Como atualizar este arquivo

- **Decisão nova fechada em conversa** → adicione bullet na seção certa
- **Decisão revertida** → não apague o bullet original; **risque** (`~~texto~~`) e adicione a nova abaixo com data e razão
- **Decisão deixada em aberto** → vai pra "Em aberto"
- **Não** edite este arquivo em silêncio durante implementação. Decisões existem em conversa explícita
