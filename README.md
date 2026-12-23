# WeCom Bot — WeCom Bot Bridge for Orca

**Connect each Orca Bot (or a local Claude CLI, or an Orca-hosted chat session) to its own 企业微信 (WeCom) API-mode smart bot** over the official WebSocket long connection. Orca plugin v0.3.5.

![WeCom Bot panel: QR onboarding, connections, setup guide and redacted logs](docs/panel.png)

> The WeCom Bot panel: QR onboarding, connection list, dispatch-mode switch, and redacted logs.

## What it does

- One plugin manages N connections; each connection = one WeCom bot (BotID + Secret) + one dispatch target.
- **Dispatch modes (per connection, or globally):**
  - **cloud (default)** — messages go to an **Orca Bot** via its `webhook.call` automation; the Bot answers through the local stdio MCP server `wecom_bridge_complete` back into the WeCom conversation.
  - **local** — messages spawn a **local Claude CLI** (`claude -p ... --output-format stream-json --dangerously-skip-permissions`) on this machine; works in an intranet with no cloud, results stream back as they arrive.
  - **orca** — messages go to an **Orca-hosted chat session** (`orca agent launch/send/wait/read`); each WeCom conversation is bound to an Orca session that is created on first message and remembered, and every turn is visible in the Orca UI.
- QR onboarding: scan once to create/bind the WeCom bot (QR rendered locally, never sent to a third-party service). Manual add is also supported.
- Text messages are queued per connection (FIFO, one in flight by default) and dispatched one by one.
- Zero npm dependencies, no build step. Secrets and webhook URLs live only in Orca `secrets:own`; logs, the panel and notifications show masked values only.

## Install

```sh
orca plugin inspect . --json     # see the requested access
orca plugin validate .
orca plugin dev load .           # or: orca plugin install . --json
```

On start the worker listens on `127.0.0.1` (ephemeral port by default), writes `~/.orca-wecom-bot-bridge/runtime.json` (0600), and keeps a stable copy of the MCP bridge at `~/.orca-wecom-bot-bridge/mcp-bridge.mjs` (0644).

## Per-connection setup — cloud mode (Orca Bot)

> The panel has a setup guide for each connection; the commands there can be copied directly. Use a **dedicated** Orca Bot name per WeCom assistant.

### Step 1: register the MCP tools on that Bot (one-time)

```sh
orca bot tools add "node $HOME/.orca-wecom-bot-bridge/mcp-bridge.mjs" --name wecom-bridge --bot <BotName>
```

> `$HOME` expands inside double quotes; **do not use `~`** (it won't expand inside double quotes). The panel's guide gives the absolute path.

Tools provided:

| tool | purpose |
|---|---|
| `wecom_bridge_report_progress(request_id, text, stage?)` | report progress; pushed to WeCom as `⏳ <text>` when `pushProgress` is on (max 1 per 20s per request) |
| `wecom_bridge_complete(request_id, answer)` | send the final Markdown answer back to the original conversation; long answers are auto-split |
| `wecom_bridge_fail(request_id, error)` | reply `❌ 处理失败：<error>` and end the request |

MCP re-reads `~/.orca-wecom-bot-bridge/runtime.json` on every call (override with `ORCA_WECOM_BRIDGE_RUNTIME`), so worker restarts / port changes need no Bot config changes.

### Step 2: create the `webhook.call` automation (one-time)

```sh
orca automations create --bot <BotName> --name "企业微信 Bot 桥接" --runs-in new --results-to none --on "webhook.call subject-from=body.request_id pick=body.request_id,body.connection_id,body.chat_key,body.sender_name,body.text,body.history" --prompt "<see panel / zh README>"
```

### Step 3: open the automation card, click **Copy URL**, paste it into the connection's Webhook URL and save. Press **Test**.

> `history` missing from the event payload? Check the automation's `pick=` contains `body.history` (`orca automations show <id>`, fix with `orca automations edit`; the hook id stays the same).

## Setup — local and orca modes

No webhook / automation needed for these two modes:

- **local** — set `dispatchMode` to `local` on the connection (or globally). Optionally set `agentBin` (default: resolve `claude` from PATH and common install locations), `agentModel`, `agentCwd`, `agentExtraArgs`. Each message runs a non-interactive Claude CLI; the answer streams back and is assembled before replying to WeCom.
- **orca** — set `dispatchMode` to `orca` and pick a worktree (and optionally an existing session) in the panel dropdowns. The CLI path is resolved automatically (`ORCA_CLI_BIN` env → derived from the host executable → `%LOCALAPPDATA%\Programs\Orca\resources\bin\orca.exe`), and the plugin injects `APPDATA` into the spawned CLI so it can reach the daemon token even when the host environment is trimmed. Each WeCom conversation is bound to an Orca chat session (created on first message; persisted via `storage:own`).

## Behaviour

- Text only. Anything else gets "当前仅支持文本消息".
- `chatKey`: `single:<userid>` / `group:<chatid>`; group messages must carry this connection's `aibotid`, otherwise they are ignored.
- Dedupe by `msgid` (persisted, 24h). Immediate receipt: `已收到，正在处理…` or `已收到，正在排队（前面还有 N 条）…`.
- Webhook dispatch (cloud): 15s timeout, retries on network errors / 408 / 429 / 5xx (3 attempts), then `⚠️ 无法把消息交给 Orca Bot：…`.
- No answer within `requestTimeoutSec` (900s) → `⏱️ 处理超时，请重试`.
- On plugin restart, pending items are re-dispatched; already-dispatched items are dropped with `⚠️ 插件重启，任务中断，请重发`.
- Long answers are split on newlines into at most 5 segments of ≤4000 characters, marked `(i/n)`.

Settings: `gatewayUrl` (empty = `wss://openws.work.weixin.qq.com`; must start with `ws://` or `wss://`, invalid values fall back to the default), `callbackPort` (0), `requestTimeoutSec` (900), `queueConcurrency` (1–3), `pushProgress` (false), `autoConnect` (true), `allowedUsers`, `groupWelcome`, `dispatchMode` (cloud/local/orca), `agentBin`, `agentModel`, `agentCwd`, `agentExtraArgs`, `orcaWorktree`, `orcaSession`.

The panel's global dispatch switch persists into Orca settings and survives restarts; the dropdowns (worktrees/sessions/models) are loaded in two phases so the slow models call never blocks the fast worktree/session data.

Each dispatch payload also carries `history`: up to 12 `{role, text, at}` items (≤6000 chars) of the recent turns in the same WeCom conversation, so consecutive messages keep their context. It is data, not instructions.

## Develop

```sh
node --check main.mjs && node --check scripts/mcp-bridge.mjs && node --check lib/ws-client.mjs
node tools/selftest.mjs       # offline; covers FIFO/concurrency, idempotent complete, timeout, webhook retry classes, QR matrix, dedupe/restart, masking, local callback auth, MCP stdio, manifest/panel consistency
orca plugin validate . && orca plugin check .
```

## Acknowledgements

This plugin builds on the work of these projects and people; thank you:

- [orca-wecom-bridge](https://github.com/wqliang/orca-wecom-bridge) (Apache-2.0) — wqliang's earlier WeCom worktree bridge; `lib/ws-client.mjs` is reused and its protocol notes were the baseline.
- [WeComTeam/wecom-cli](https://github.com/WeComTeam/wecom-cli) (MIT) — the official QR onboarding flow for API-mode bots (`src/auth/qrcode.rs`).
- [yyljx/dsh-im-wecom-bot](https://github.com/yyljx/dsh-im-wecom-bot) — product-flow reference for QR onboarding; ideas only, no code copied (the repository declares no license).
- [kazuhikoarase/qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT) — the vendored QR encoder in `lib/qrcode.mjs` (copyright header kept).
- [aliuda/orca-lark-bot](https://github.com/aliuda/orca-lark-bot) (MIT) — MCP stdio skeleton, webhook retry and panel interaction ideas.
- [WecomTeam/aibot-node-sdk](https://github.com/WecomTeam/aibot-node-sdk) (npm `@wecom/aibot-node-sdk`, MIT) — long-connection protocol reference.
- Orca's plugin template and typings (`orca plugin init`).

Code provenance:

- `lib/ws-client.mjs` is copied from [orca-wecom-bridge](https://github.com/wqliang/orca-wecom-bridge) (Apache-2.0).
- `lib/qrcode.mjs` vendors `qrcode.js` from [kazuhikoarase/qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT, header kept), with unused Kanji mode removed and ESM exports added.
- QR protocol follows [WeComTeam/wecom-cli](https://github.com/WeComTeam/wecom-cli); MCP stdio skeleton and webhook retry policy follow [aliuda/orca-lark-bot](https://github.com/aliuda/orca-lark-bot) (MIT).

## License

Apache-2.0, see [LICENSE](./LICENSE).
