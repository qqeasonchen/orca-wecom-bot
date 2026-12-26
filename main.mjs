// wecom-bot-bridge — 每个 Orca Bot 连接自己的企业微信「API 模式智能机器人（长连接）」。
//
// 结构（全部在一个 host 级 trusted-worker 里）：
//   入站企微消息 → 去重 → 白名单 → 只收文本 → 入队 → 立刻回执 →
//   FIFO 派发（每条连接串行，默认在途 1）→ POST Orca Bot 的 webhook.call 自动化 →
//   Bot 通过 MCP（scripts/mcp-bridge.mjs）回调本地 HTTP → 结果 markdown 回到企微。
//
// 一条连接 = 一个企微机器人（BotID + Secret）+ 绑定的一个 Orca Bot（名字 + webhook URL）。
// 绝不允许多个 Orca Bot 共用一个企微助手：webhook URL 与企微凭证都按连接 id 独立存取。
//
// 本文件里用到的 Orca worker API 均已对照已安装包（1.4.29x）的插件文档复核：
//   · export default activate(orca) / export function deactivate()
//   · orca.storage.get/set/delete、orca.secrets.get/set/delete、orca.secrets.protection()、
//     orca.settings.get(key)、orca.panels.handle(name, fn)、orca.panels.post(event, payload)、
//     orca.commands.register(id, fn)、orca.host.call('statusBar.update'|'notifications.show', …)、
//     orca.log(message)
//   · 未申请的 capability 一律不调用；statusBar.update / notifications.show 失败只记日志。

import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promises as fs } from 'node:fs';

import { LogRing } from './lib/log.mjs';
import { Queue } from './lib/queue.mjs';
import { WeComConn, CONN_STATUS, statusLabel, GATEWAY_DEFAULT } from './lib/connections.mjs';
import { postToBotWebhook, buildDispatchPayload, describeDispatchResult } from './lib/webhook.mjs';
import { runLocalAgent, resolveLocalAgentBin, normalizeLocalAgent } from './lib/local-agent.mjs';
import { dispatchOrca, sendOrcaMessage, waitForAnswer, normalizeOrcaAgent } from './lib/orca-agent.mjs';
import { buildQuestionCard, buildQuestionCardPicked, optionIndexOfButtonKey, formatQuestionPrompt } from './lib/orca-agent.mjs';
import { resolveOrcaBin, orcaBinCandidates, buildOrcaEnv } from './lib/orca-bin.mjs';
import { startCallbackServer } from './lib/callback-server.mjs';
import { writeRuntimeDescriptor, removeRuntimeDescriptor, installMcpBridge, mcpBridgePath } from './lib/runtime.mjs';
import { requestQrCode, pollQrCode, QR_TTL_MS, QR_POLL_INTERVAL_MS } from './lib/qr.mjs';
import { appendRound, buildHistory, normalizeRounds } from './lib/history.mjs';
import { qrToSvg } from './lib/qrcode.mjs';
import {
  maskId, maskUrl, redact, formatError, newConnectionId, jsonSafe, isoNow,
  splitList, clampInt, clockText,
} from './lib/util.mjs';

export const PLUGIN_VERSION = '0.4.3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// 存储键（storage:own 只放非密状态；secret / webhook URL 放 secrets:own）
// ---------------------------------------------------------------------------

export const K = {
  CONNECTIONS: 'wecom.connections',
  QUEUE_PREFIX: 'wecom.queue.',            // + connectionId
  DEDUPE_PREFIX: 'wecom.dedupe.',          // + connectionId
  HISTORY_PREFIX: 'wecom.history.',        // + connectionId → { [chatKey]: rounds[] }
  ORCA_SESSIONS_PREFIX: 'wecom.orcaSessions.',  // + connectionId → { [chatKey]: orcaSessionId }
  SECRET_PREFIX: 'wecom.botSecret.',       // + connectionId
  WEBHOOK_PREFIX: 'wecom.webhookUrl.',     // + connectionId
};

export const SECRET_RETENTION_MS = 24 * 60 * 60 * 1000; // 去重至少保留 24h
export const PROGRESS_THROTTLE_MS = 20 * 1000;
/** 已成功回传过的 request_id 的墓碑：保留 24h，用于把重复回传变成幂等 200。 */
export const TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;
/** 面板「测试」按钮发出的 req_test_* 墓碑只保留 10 分钟。 */
export const TEST_TOMBSTONE_TTL_MS = 10 * 60 * 1000;
/** 扫码会话成功后，凭证只保留 10 分钟供保存。 */
export const QR_CREDENTIAL_TTL_MS = 10 * 60 * 1000;
export const UNKNOWN_REQUEST = { ok: false, status: 404, error: 'unknown or expired request_id' };

// ---------------------------------------------------------------------------
// 设置默认值
// ---------------------------------------------------------------------------

export const SETTING_DEFAULTS = Object.freeze({
  gatewayUrl: '',
  callbackPort: 0,
  requestTimeoutSec: 900,
  queueConcurrency: 1,
  pushProgress: false,
  autoConnect: true,
  allowedUsers: '',
  groupWelcome: '',
  agentBin: '',                      // claude/codex 可执行文件路径，空 = 自动解析
  agentModel: '',                    // 本地 agent 的 --model 模型名（claude / codex），空 = 默认
  agentCwd: '',                      // agent 工作目录，空 = 插件目录
  agentExtraArgs: '',                // 逗号分隔的额外 CLI 参数
  orcaWorktree: '',                  // orca 模式：chat 会话绑定的 worktree selector，空 = 当前目录所在工作区
  orcaSession: '',                   // orca 模式：绑定的已有会话 id（空 = 每个企微会话首次自动新建并记忆）
});

/** worktree selector → 本地路径：path:G:\x 取前缀后段；id:repo::G:\x / repo::G:\x 取 :: 后段（折叠多重反斜杠）。非这两种格式返回 ''。 */
export function worktreePathOf(selector) {
  const s = String(selector ?? '').replace(/\\{2,}/g, '\\').trim();
  if (!s) return '';
  if (/^path:/i.test(s)) return s.slice(5).trim();
  const i = s.indexOf('::');
  if (i >= 0 && (/^id:/i.test(s) || /^[\w-]{8,}$/i.test(s.slice(0, i)))) return s.slice(i + 2).trim();
  return '';
}

/** 网关地址校验：空 = 用默认；否则必须以 ws:// 或 wss:// 开头。 */
export function gatewayUrlProblem(value) {
  const v = String(value ?? '').trim();
  if (!v) return null;
  if (!/^wss?:\/\//i.test(v)) return '长连接网关地址必须以 ws:// 或 wss:// 开头';
  try { new URL(v); } catch { return '长连接网关地址不是合法 URL'; }
  return null;
}

export function normalizeSettings(raw = {}) {
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    gatewayUrl: (() => {
      const v = typeof s.gatewayUrl === 'string' ? s.gatewayUrl.trim() : '';
      return gatewayUrlProblem(v) ? '' : v;   // 非法值回退默认网关，避免连错地址
    })(),
    callbackPort: clampInt(s.callbackPort, 0, 65535, SETTING_DEFAULTS.callbackPort),
    requestTimeoutSec: clampInt(s.requestTimeoutSec, 60, 3600, SETTING_DEFAULTS.requestTimeoutSec),
    queueConcurrency: clampInt(s.queueConcurrency, 1, 3, SETTING_DEFAULTS.queueConcurrency),
    pushProgress: s.pushProgress === true,
    autoConnect: s.autoConnect !== false,
    allowedUsers: typeof s.allowedUsers === 'string' ? s.allowedUsers : '',
    groupWelcome: typeof s.groupWelcome === 'string' ? s.groupWelcome : '',
    agentBin: typeof s.agentBin === 'string' ? s.agentBin.trim() : '',
    agentModel: typeof s.agentModel === 'string' ? s.agentModel.trim() : '',
    agentCwd: typeof s.agentCwd === 'string' ? s.agentCwd.trim() : '',
    agentExtraArgs: typeof s.agentExtraArgs === 'string' ? s.agentExtraArgs : '',
    orcaWorktree: typeof s.orcaWorktree === 'string' ? s.orcaWorktree.trim() : '',
    orcaSession: typeof s.orcaSession === 'string' ? s.orcaSession.trim() : '',
  };
}

// ---------------------------------------------------------------------------
// 纯逻辑：消息分类 / 连接元数据
// ---------------------------------------------------------------------------

/** chatKey：单聊 single:<userid>，群聊 group:<chatid>。 */
export function chatKeyOf(body) {
  if (!body || typeof body !== 'object') return null;
  const chattype = String(body.chattype ?? '').toLowerCase();
  const chatid = typeof body.chatid === 'string' ? body.chatid.trim() : '';
  if (chattype === 'group' || (chatid && chattype !== 'single')) {
    return chatid ? `group:${chatid}` : null;
  }
  const uid = body.from?.userid ?? body.userid ?? '';
  return uid ? `single:${String(uid).trim()}` : null;
}

/** 企微 chatid 是「单聊填 userid，群聊填 chatid」。 */
export function chatIdOf(chatKey) {
  const s = String(chatKey ?? '');
  const i = s.indexOf(':');
  return i >= 0 ? s.slice(i + 1) : s;
}

export function chatTypeOf(chatKey) {
  return String(chatKey ?? '').startsWith('group:') ? 'group' : 'single';
}

/**
 * 群聊防串线：回调 body.aibotid 必须等于本连接的 BotID。
 * 返回 'ok' | 'mismatch'（明确不一致，忽略）| 'missing'（字段缺失，兼容放行）。
 */
export function checkGroupOwnership({ chatKey, body, botId }) {
  if (!chatTypeOf(chatKey).startsWith('group')) return 'ok';
  const expected = String(botId ?? '').trim();
  const actual = String(body?.aibotid ?? '').trim();
  if (!expected || !actual) return 'missing';
  return expected === actual ? 'ok' : 'mismatch';
}

/** 回调 req_id：优先 headers.req_id。 */
export function callbackReqId(headers) {
  return String(headers?.req_id ?? headers?.reqId ?? '').trim();
}

/** 从企微消息体里取文本。 */
export function textOf(body) {
  const t = body?.text?.content;
  if (typeof t === 'string') return t;
  if (typeof body?.content === 'string') return body.content;
  return '';
}

export function msgTypeOf(body) {
  const t = body?.msgtype ?? body?.msg_type ?? body?.msg?.msgtype;
  return typeof t === 'string' && t ? t : 'unknown';
}

export const TEXT_ONLY_REPLY = '当前仅支持文本消息，图片、文件、语音请转成文字再发给我。';

/** 连接元数据：规范化 + 校验。返回 { ok, errors, meta }。 */
export function normalizeConnectionMeta(input, { isNew = false, existing = null, dispatchMode = 'cloud', localAgent = 'claude', orcaAgent = 'claude' } = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const errors = [];
  // 派发模式 / 本地 Agent / Orca Agent 都是连接级配置（没有全局默认）；仅旧数据迁移或未传时回退：
  // 显式传入值 > 已有值 > 迁移用的旧全局值 > 内置默认（cloud / claude / claude）。
  const pickMode = (v) => (['local', 'orca', 'cloud'].includes(v) ? v : '');
  const modeRaw = typeof src.dispatchMode === 'string' ? src.dispatchMode.trim() : (existing?.dispatchMode ?? '');
  const effectiveMode = pickMode(modeRaw) || pickMode(existing?.dispatchMode) || pickMode(dispatchMode) || 'cloud';
  const localRaw = typeof src.localAgent === 'string' ? src.localAgent.trim() : '';
  const localAgentVal = normalizeLocalAgent(localRaw || existing?.localAgent || localAgent);
  const orcaRaw = typeof src.orcaAgent === 'string' ? src.orcaAgent.trim() : '';
  const orcaAgentVal = normalizeOrcaAgent(orcaRaw || existing?.orcaAgent || orcaAgent);
  const name = String(src.name ?? '').trim().slice(0, 60);
  const botId = String(src.botId ?? existing?.botId ?? '').trim();
  // botName 仅用于日志/展示（派发时 rt.meta.botName || rt.meta.name 兜底），本地模式非必填，默认借连接名
  const botName = String(src.botName ?? '').trim().slice(0, 80) || name;
  const secretProvided = typeof src.secret === 'string' ? src.secret.trim() : '';
  const webhookProvided = typeof src.webhookUrl === 'string' ? src.webhookUrl.trim() : '';

  if (!name) errors.push('连接名称不能为空。');
  if (!botId) errors.push('BotID 不能为空（企微工作台里 API 模式机器人的 ID）。');
  if (isNew && !secretProvided) errors.push('Secret 不能为空。');
  // botName/webhook 只有云模式才必填：本地与 Orca 托管都不经 Orca Cloud，botName 默认借连接名
  const needCloud = effectiveMode === 'cloud';
  if (needCloud && !botName) errors.push('请填写要绑定的 Orca Bot 名称。');
  if (isNew && !webhookProvided && needCloud) {
    errors.push('云模式需要 Orca Bot Webhook URL（自动化卡片上的 Copy URL）；本地模式 / Orca 托管模式无需填写。');
  }
  if (webhookProvided && !/^https?:\/\//i.test(webhookProvided)) {
    errors.push('Webhook URL 必须以 http:// 或 https:// 开头。');
  }

  const meta = {
    id: src.id || existing?.id || newConnectionId(),
    name,
    botId,
    botName,
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    hasSecret: Boolean(secretProvided || existing?.hasSecret),
    hasWebhook: Boolean(webhookProvided || existing?.hasWebhook),
    // 展示用脱敏快照；真实值只存在 secrets:own
    webhookHint: webhookProvided ? maskUrl(webhookProvided) : (existing?.webhookHint ?? ''),
    // 面板提示（非致命），如「同一 Orca Bot 已有另一条连接」
    detail: typeof src.detail === 'string' ? src.detail.slice(0, 200) : (existing?.detail ?? ''),
    // 每条连接各自的派发配置（新建/编辑连接时选择；无全局默认）；worktree/会话也可按连接各绑各的
    dispatchMode: effectiveMode,
    localAgent: localAgentVal,
    orcaAgent: orcaAgentVal,
    orcaWorktree: typeof src.orcaWorktree === 'string' ? src.orcaWorktree.trim() : (existing?.orcaWorktree ?? ''),
    orcaSession: typeof src.orcaSession === 'string' ? src.orcaSession.trim() : (existing?.orcaSession ?? ''),
  };
  return { ok: errors.length === 0, errors, meta, secret: secretProvided, webhookUrl: webhookProvided };
}

/** 回执文案。headCount = 前面还有多少条（不含在途）。 */
export function receiptText(headCount) {
  return headCount > 0 ? `已收到，正在排队（前面还有 ${headCount} 条）…` : '已收到，正在处理…';
}

// ---------------------------------------------------------------------------
// 运行时容器：把 Orca 宿主依赖收敛在这里，便于自测替换
// ---------------------------------------------------------------------------

export class Bridge {
  /** @type {Map<string, string>} connectionId → secret（仅用于日志脱敏） */
  #secretCache = new Map();
  /** agent models 命令在当前 Orca 版本不存在时置 true（本次会话不再重试）。 */
  #modelsCmdUnavailable = false;

  /**
   * @param {object} deps
   * @param {object} deps.orca
   * @param {object} [deps.fetchImpl]
   * @param {Function} [deps.SocketImpl]       WS 实现
   * @param {object} [deps.timers]
   * @param {Function} [deps.now]
   * @param {object} [deps.qr]                { requestQrCode, pollQrCode }
   * @param {string} [deps.mcpSourcePath]     scripts/mcp-bridge.mjs 的真实路径
   */
  constructor(deps) {
    this.orca = deps.orca;
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    this.SocketImpl = deps.SocketImpl;
    this.agentRunner = deps.agentRunner ?? null;   // 可注入的本地 agent 运行器（自测用）；null = 用 runLocalAgent
    this.now = deps.now ?? (() => Date.now());
    this.qr = deps.qr ?? { requestQrCode, pollQrCode };
    this.mcpSourcePath = deps.mcpSourcePath ?? path.join(__dirname, 'scripts', 'mcp-bridge.mjs');
    this.startedAt = this.now();

    this.log = new LogRing({
      sink: (line) => { try { this.orca?.log?.(line); } catch { /* 已卸载 */ } },
      extraSecrets: () => [...this.#secretCache.values()],
    });

    /** @type {Map<string, object>} connectionId → Runtime（meta + conn + queue） */
    this.conns = new Map();
    /** @type {Map<string, {scode, authUrl, svg, startedAt, timer, status, botIdMasked, secret?, successAt?}>} */
    this.qrSessions = new Map();
    /** @type {Map<string, number>} request_id → 过期时间；用于幂等 complete/fail */
    this.tombstones = new Map();
    this.settingsSubscription = null;
    this.callback = null;
    this.timers = {
      setInterval: deps.timers?.setInterval ?? setInterval,
      clearInterval: deps.timers?.clearInterval ?? clearInterval,
      setTimeout: deps.timers?.setTimeout ?? setTimeout,
      clearTimeout: deps.timers?.clearTimeout ?? clearTimeout,
    };
    this.sweepTimer = null;
    this.settings = { ...SETTING_DEFAULTS };
    this.stopped = false;
  }

  // ------------------------------------------------------------------ 启停

  async start() {
    this.settings = normalizeSettings(await this.#readSettings());
    await this.#loadConnections();
    await this.#startCallbackServer();
    await this.#installMcpBridge();
    if (this.settings.autoConnect) {
      for (const rt of this.conns.values()) {
        if (rt.meta.hasSecret) this.connect(rt.meta.id).catch(() => {});
      }
    }
    // 补派发：覆盖「启动时日志去重表还在异步加载」「连接在派发后才变为 online」等时序空档
    this.drainTimer = this.timers.setInterval(() => {
      for (const rt of this.conns.values()) {
        if (rt.queue.pendingCount > 0 && rt.conn?.online) {
          this.drain(rt).catch((err) => this.log.error(`[${rt.meta.name}] 补派发失败：${formatError(err)}`));
        }
      }
    }, 1000);
    this.drainTimer?.unref?.();
    // 每 5 秒：超时检测 + 去重表清理
    this.sweepTimer = this.timers.setInterval(() => { this.sweep().catch((e) => this.log.error(`巡检失败：${formatError(e)}`)); }, 5000);
    this.sweepTimer?.unref?.();
    this.#subscribeSettings();
    this.log.info(`插件已启动 · 版本 ${PLUGIN_VERSION} · 连接 ${this.conns.size} 条 · MCP=${mcpBridgePath()}`);
    this.#broadcastStatus();
  }

  async stop() {
    this.stopped = true;
    try { this.settingsSubscription?.dispose?.(); } catch { /* ignore */ }
    this.settingsSubscription = null;
    this.tombstones.clear();
    if (this.sweepTimer) { this.timers.clearInterval(this.sweepTimer); this.sweepTimer = null; }
    if (this.drainTimer) { this.timers.clearInterval(this.drainTimer); this.drainTimer = null; }
    for (const sess of this.qrSessions.values()) this.timers.clearInterval(sess.timer);
    this.qrSessions.clear();
    for (const rt of this.conns.values()) {
      try { rt.conn.stop(); } catch { /* ignore */ }
      rt.conn = null;
    }
    if (this.callback) {
      await this.callback.close().catch(() => {});
      this.callback = null;
    }
    await removeRuntimeDescriptor().catch(() => {});
    this.log.info('插件已停止。');
  }

  async #readSettings() {
    const out = { ...SETTING_DEFAULTS };
    const api = this.orca?.settings;
    if (!api) return out;
    for (const key of Object.keys(SETTING_DEFAULTS)) {
      try {
        let v;
        // 宿主签名：settings.get(key) 读单项；也兼容只提供 get() 返回全部对象的实现
        v = await api.get(key);
        if (v === undefined) {
          const all = await api.get();
          v = all && typeof all === 'object' ? all[key] : undefined;
        }
        if (v !== undefined && v !== null) out[key] = v;
      } catch (err) {
        this.log.warn(`读取设置 ${key} 失败，使用默认值：${formatError(err)}`);
      }
    }
    return out;
  }

  /** 监听 Orca 设置变化：重读设置并更新各队列并发度，再广播给面板。 */
  #subscribeSettings() {
    const api = this.orca?.settings;
    if (!api || typeof api.onDidChange !== 'function') return;
    try {
      this.settingsSubscription = api.onDidChange(() => {
        this.reloadSettings('Orca 设置已变更')
          .catch((err) => this.log.warn(`重读设置失败：${formatError(err)}`));
      });
    } catch (err) {
      this.log.warn(`订阅设置变化失败（不影响使用）：${formatError(err)}`);
    }
  }

  /** 重读设置：更新并发度并广播状态，返回新的设置。 */
  async reloadSettings(reason = '设置已重载') {
    const before = { ...this.settings };
    const raw = await this.#readSettings();
    const gwProblem = gatewayUrlProblem(raw.gatewayUrl);
    if (gwProblem) this.log.warn(`设置 gatewayUrl 无效（${gwProblem}），已回退默认网关 ${GATEWAY_DEFAULT}。`);
    this.settings = normalizeSettings(raw);
    for (const rt of this.conns.values()) rt.queue.concurrency = this.settings.queueConcurrency;
    if (before.queueConcurrency !== this.settings.queueConcurrency) {
      this.log.info(`${reason}：每条连接并发 ${before.queueConcurrency} → ${this.settings.queueConcurrency}`);
    } else {
      this.log.info(`${reason}：已重读设置。`);
    }
    this.#broadcastStatus();
    return { ...this.settings };
  }

  /** 旧版本把派发模式 / Agent 存在全局设置里：仅用于把老连接迁移成连接级字段。 */
  async #legacyDispatchDefaults() {
    const out = { dispatchMode: 'cloud', localAgent: 'claude', orcaAgent: 'claude' };
    const api = this.orca?.settings;
    if (!api || typeof api.get !== 'function') return out;
    let all = null;
    try { all = await api.get(); } catch { all = null; }
    if (!all || typeof all !== 'object') {
      all = {};
      for (const k of ['dispatchMode', 'localAgent', 'orcaAgent']) {
        try {
          const v = await api.get(k);
          if (v !== undefined && v !== null) all[k] = v;
        } catch { /* 读不到就按默认 */ }
      }
    }
    if (['local', 'orca', 'cloud'].includes(all.dispatchMode)) out.dispatchMode = all.dispatchMode;
    out.localAgent = normalizeLocalAgent(all.localAgent);
    out.orcaAgent = normalizeOrcaAgent(all.orcaAgent);
    return out;
  }

  async #loadConnections() {
    let list = [];
    try {
      const saved = await this.orca.storage.get(K.CONNECTIONS);
      if (Array.isArray(saved)) list = saved;
    } catch (err) {
      this.log.error(`读取连接列表失败：${formatError(err)}`);
    }
    const legacy = await this.#legacyDispatchDefaults();
    for (const rawMeta of list) {
      if (!rawMeta || typeof rawMeta !== 'object' || !rawMeta.id) continue;
      const meta = normalizeConnectionMeta(rawMeta, {
        isNew: false, existing: rawMeta,
        dispatchMode: legacy.dispatchMode, localAgent: legacy.localAgent, orcaAgent: legacy.orcaAgent,
      }).meta;
      let secret = null;
      try { secret = await this.orca.secrets.get(K.SECRET_PREFIX + meta.id); } catch { /* 密钥库不可用 */ }
      if (secret) this.#secretCache.set(meta.id, secret);
      const rt = {
        meta: { ...meta, hasSecret: Boolean(secret) },
        secret,
        webhookUrl: await this.#readWebhook(meta.id),
        conn: null,
        queue: new Queue({
          connectionId: meta.id,
          concurrency: this.settings.queueConcurrency,
          now: this.now,
          persist: (items) => this.#persistQueue(meta.id, items),
        }),
        dedupe: new Map(),
        progressAt: new Map(),
        pendingCards: new Map(),   // chatKey → {task_id, question, options, sessionId, sentAt}：等待用户点按钮的问题卡
      };
      await this.#restoreQueue(rt);
      this.conns.set(meta.id, rt);
    }
  }

  async #readWebhook(connectionId) {
    try { return (await this.orca.secrets.get(K.WEBHOOK_PREFIX + connectionId)) || ''; } catch { return ''; }
  }

  async #persistConnections() {
    const list = [...this.conns.values()].map((rt) => rt.meta);
    await this.orca.storage.set(K.CONNECTIONS, jsonSafe(list));
  }

  async #persistQueue(connectionId, items) {
    try {
      await this.orca.storage.set(K.QUEUE_PREFIX + connectionId, jsonSafe(items));
    } catch (err) {
      this.log.warn(`持久化队列失败（${connectionId.slice(0, 10)}…）：${formatError(err)}`);
    }
  }

  /**
   * 插件重启恢复：
   *   · dispatched 项 → 回「插件重启，任务中断，请重发」后丢弃（避免重复执行）
   *   · dispatching 项 → 视为 pending 重新派发（之前那次 POST 结果未知，宁可重发一次）
   *   · pending → 重新派发
   */
  async #restoreQueue(rt) {
    let saved = null;
    try { saved = await this.orca.storage.get(K.QUEUE_PREFIX + rt.meta.id); } catch { /* ignore */ }
    if (!Array.isArray(saved) || saved.length === 0) return;
    const interrupted = [];
    const keep = [];
    for (const it of saved) {
      if (!it || typeof it !== 'object' || !it.request_id) continue;
      if (it.state === 'dispatched') { interrupted.push(it); continue; }
      keep.push({ ...it, state: 'pending' });
    }
    rt.queue.restore(keep);
    if (interrupted.length) {
      this.log.warn(
        `[${rt.meta.name}] 插件重启：${interrupted.length} 条已派发但未回传的请求被丢弃（避免重复执行），` +
        '已尽力通知企微「请重发」。',
      );
      // 连接起来后才能发提示；这里先挂到待通知列表，连接成功后发出
      rt.rebootNotices = interrupted.map((it) => it.chat_key);
    }
    if (keep.length) this.log.info(`[${rt.meta.name}] 恢复 ${keep.length} 条未派发请求，将重新派发。`);
  }

  async #startCallbackServer() {
    const port = this.settings.callbackPort;
    try {
      this.callback = await startCallbackServer({
        port,
        handler: {
          progress: (p) => this.onProgress(p),
          complete: (p) => this.onComplete(p),
          fail: (p) => this.onFail(p),
        },
        log: this.log,
      });
    } catch (err) {
      this.log.error(`本地回调服务启动失败（端口 ${port}）：${formatError(err)}。请在设置里换一个 callbackPort 或改为 0。`);
      return;
    }
    try {
      await writeRuntimeDescriptor({ callbackUrl: this.callback.url, token: this.callback.token, version: PLUGIN_VERSION });
      this.log.info(`本地回调服务已启动：127.0.0.1:${this.callback.port}（runtime.json 已更新）`);
    } catch (err) {
      this.log.error(`写入 runtime.json 失败：${formatError(err)}`);
    }
  }

  async #installMcpBridge() {
    try {
      const r = await installMcpBridge(this.mcpSourcePath);
      this.log.info(`MCP 桥稳定副本${r.written ? '已更新' : '已就绪'}：${r.path}`);
    } catch (err) {
      this.log.warn(`复制 MCP 桥到稳定路径失败：${formatError(err)}。注册命令可改用插件目录内的 scripts/mcp-bridge.mjs。`);
    }
  }

  // ------------------------------------------------------------ 连接生命周期

  async connect(connectionId) {
    const rt = this.conns.get(connectionId);
    if (!rt) throw new Error(`连接不存在：${connectionId}`);
    if (!rt.secret) {
      const secret = await this.orca.secrets.get(K.SECRET_PREFIX + connectionId).catch(() => null);
      rt.secret = secret || null;
    }
    if (!rt.secret) {
      this.log.error(`[${rt.meta.name}] 无法连接：缺少 Secret（密钥库不可用或已被删除），请编辑连接重新填写。`);
      return { ok: false, error: '缺少 Secret' };
    }
    if (!rt.webhookUrl) rt.webhookUrl = await this.#readWebhook(connectionId);

    if (!rt.conn) {
      rt.conn = new WeComConn({
        connectionId: rt.meta.id,
        botId: rt.meta.botId,
        secret: rt.secret,
        label: rt.meta.name,
        // 私有部署：每条连接都使用全局 gatewayUrl（空 = 默认网关）
        gateway: this.settings.gatewayUrl || GATEWAY_DEFAULT,
        onCallback: (kind, body, headers) => this.onCallback(rt, kind, body, headers),
        onStatus: (status, detail) => {
          this.#broadcastStatus();
          if (status === CONN_STATUS.AUTH_FAILED) {
            this.notify(`[${rt.meta.name}] 企业微信认证失败`, detail || '请检查 BotID 与 Secret');
          }
          if (status === CONN_STATUS.ONLINE) {
            this.drain(rt).catch(() => {});
            this.#sendRebootNotices(rt).catch(() => {});
          }
        },
        log: this.log,
        ...(this.SocketImpl ? { SocketImpl: this.SocketImpl } : {}),
      });
    } else {
      rt.conn.update({ botId: rt.meta.botId, secret: rt.secret, label: rt.meta.name });
    }
    rt.conn.start();
    return { ok: true };
  }

  disconnect(connectionId) {
    const rt = this.conns.get(connectionId);
    if (!rt) return { ok: false, error: '连接不存在' };
    rt.conn?.stop();
    rt.conn = null;
    this.#broadcastStatus();
    return { ok: true };
  }

  async #sendRebootNotices(rt) {
    const list = rt.rebootNotices;
    if (!Array.isArray(list) || list.length === 0) return;
    rt.rebootNotices = [];
    for (const chatKey of list) {
      await this.#sendToChat(rt, chatKey, '⚠️ 插件重启，任务中断，请重发');
    }
  }

  async #sendToChat(rt, chatKey, text) {
    if (!rt?.conn?.online) return { ok: false, error: '连接不在线' };
    const chatid = chatIdOf(chatKey);
    if (!chatid) return { ok: false, error: 'chatKey 无效' };
    // 显式 chat_type：企微主动推送不填会「优先按群聊处理」，单聊（chatid=userid）必须给 1
    const r = await rt.conn.sendMarkdown(chatid, text, { chatType: chatTypeOf(chatKey) === 'group' ? 2 : 1 });
    return r?.ok ? { ok: true } : { ok: false, error: r?.errmsg || `errcode ${r?.errcode}` };
  }

  /**
   * 统一回传出口：普通文本走 markdown；AskUserQuestion 结构（answer.__question）优先发
   * 企微可点击模板卡片，失败（或选项超 6 个）降级为编号文本。发卡片成功时登记
   * chatKey → {task_id, question, options}，供 template_card_event 点击回查。
   */
  async #sendAnswer(rt, chatKey, answer, { sessionId = '' } = {}) {
    const q = answer && typeof answer === 'object' ? answer.__question : null;
    if (!q || !q.text) return this.#sendToChat(rt, chatKey, String(answer ?? ''));
    const built = buildQuestionCard(q.text, q.options, q.itemId);
    if (built) {
      const chatid = chatIdOf(chatKey);
      // 显式 chat_type：单聊必须 1，否则企微按群聊解析 userid，卡片投递失败（收不到）
      const chatType = chatTypeOf(chatKey) === 'group' ? 2 : 1;
      const r = await rt.conn?.sendCard?.(chatid, built.card, { chatType });
      if (r && r.ok) {
        // 登记待点击卡片（同 chatKey 覆盖：一个会话同时只有一张有效问题卡）
        rt.pendingCards?.set(chatKey, {
          task_id: built.task_id,
          itemId: String(q.itemId || ''),
          question: q.text,
          options: Array.isArray(q.options) ? q.options : [],
          sessionId: sessionId || q.sessionId || '',
          sentAt: this.now(),
        });
        this.log.info(`[${rt.meta.name}] 已发问题卡片（task_id=${built.task_id.slice(0, 16)}… · ${chatKey} · chat_type=${chatType} · ${built.card.button_list.length} 个按钮）`);
        return { ok: true, card: true };
      }
      this.log.warn(`[${rt.meta.name}] 问题卡片发送失败（${r?.errmsg ?? r?.errcode ?? '无回执'}），降级为文本。`);
    }
    return this.#sendToChat(rt, chatKey, formatQuestionPrompt(q.text, q.options));
  }

  // ------------------------------------------------------------ 入站消息

  /** 企微回调入口：message 在这里处理，event 只处理 enter_chat 欢迎语。 */
  async onCallback(rt, kind, body, headers) {
    if (kind === 'event') return this.onEvent(rt, body, headers);

    const reqId = callbackReqId(headers);
    const msgid = String(body?.msgid ?? body?.msg_id ?? '').trim();
    const chatKey = chatKeyOf(body);

    if (!chatKey) {
      this.log.warn(`[${rt.meta.name}] 无法识别会话（缺 chatid / userid），忽略该消息。`);
      return;
    }

    // 群聊：aibotid 必须属于本连接
    const owner = checkGroupOwnership({ chatKey, body, botId: rt.meta.botId });
    if (owner === 'mismatch') {
      this.log.info(`[${rt.meta.name}] 忽略群消息：aibotid=${maskId(body?.aibotid)} 不属于本连接，防止多机器人同群串线。`);
      return;
    }
    if (owner === 'missing') {
      this.log.warn(`[${rt.meta.name}] 群消息缺少 aibotid 字段，按兼容模式放行（请确认同群没有第二个机器人）。`);
    }

    // 去重（持久化 + 内存），至少 24h
    if (!(await this.#seenOnce(rt, msgid))) {
      this.log.info(`[${rt.meta.name}] 重复消息已忽略（msgid=${maskId(msgid, 6, 4)}）。`);
      return;
    }

    // 白名单
    const senderId = String(body?.from?.userid ?? body?.userid ?? '').trim();
    const allow = splitList(this.settings.allowedUsers);
    if (allow.length > 0 && !allow.includes(senderId)) {
      this.log.info(`[${rt.meta.name}] 用户 ${maskId(senderId)} 不在白名单，已拒绝。`);
      await rt.conn?.respond(reqId, '你不在本机器人允许使用的用户名单内，请联系管理员在 Orca 插件设置里添加 allowedUsers。');
      return;
    }

    // 只处理文本
    const msgtype = msgTypeOf(body);
    if (msgtype !== 'text') {
      this.log.info(`[${rt.meta.name}] 收到非文本消息（${msgtype}），已提示忽略。`);
      await rt.conn?.respond(reqId, TEXT_ONLY_REPLY);
      return;
    }
    const text = textOf(body);
    if (!text.trim()) {
      await rt.conn?.respond(reqId, '消息内容为空，请发送要处理的问题。');
      return;
    }
    if (!rt.webhookUrl && rt.meta.dispatchMode === 'cloud') {
      this.log.error(`[${rt.meta.name}] 未配置 Webhook URL，无法派发。请在面板「接入指引」里创建自动化并粘贴 URL，或切换到本地/Orca 托管模式。`);
      await rt.conn?.respond(reqId, `⚠️ 该连接还没有配置 Orca Bot Webhook URL，请在 Orca 插件面板里补齐。`);
      return;
    }

    const senderName = String(body?.from?.name ?? body?.from?.alias ?? senderId ?? '').trim();
    const { item, position } = rt.queue.enqueue({
      text,
      chatKey,
      chatType: chatTypeOf(chatKey),
      senderId,
      senderName,
      msgid,
      reqId,
    });
    // Queue 不感知 label，这里写回队列项后统一重新持久化（派发时原样透传给 Bot）
    item.bot_label = rt.meta.botName || rt.meta.name;
    await this.#persistQueue(rt.meta.id, rt.queue.items);

    this.log.info(`[${rt.meta.name}] 入队 ${item.request_id.slice(0, 12)}… · ${chatKey} · 排队 ${position}`);

    // 立刻回执：排在本条之前的 active 项（含已派发在等回传的 dispatched）为 0 → 正在处理；
    // 否则报「前面还有 N 条」。position 是入队前的队列长度，口径与此一致。
    const head = position;
    await rt.conn?.respond(reqId, receiptText(head));

    this.drain(rt).catch((err) => this.log.error(`[${rt.meta.name}] 派发异常：${formatError(err)}`));
  }

  async onEvent(rt, body, headers) {
    const evType = String(body?.event?.eventtype ?? body?.eventtype ?? '').toLowerCase();
    if (evType === 'template_card_event') return this.#onCardEvent(rt, body, headers);
    if (evType !== 'enter_chat') return;
    const welcome = String(this.settings.groupWelcome ?? '').trim();
    if (!welcome) return;
    const reqId = callbackReqId(headers);
    if (!reqId) return;
    const r = await rt.conn?.respondWelcome(reqId, welcome);
    if (r && !r.ok) this.log.warn(`[${rt.meta.name}] 发送欢迎语失败：${r.errmsg ?? r.errcode}`);
  }

  /**
   * 问题卡片点击事件（template_card_event）。
   * 企微要求 5 秒内响应，所以这里只做两件快事：
   *   1) updateCard 把按钮更新成「已选」（用户立即看到反馈）；
   *   2) 把选项内容组装成文本、异步 send 进绑定的 Orca 会话（不等待回合完成）。
   * 防重复：同一 task_id 只投递一次（群聊里第二个人点同一张卡会被忽略）。
   */
  async #onCardEvent(rt, body, headers) {
    // 长连接事件帧把卡片数据放在 event.template_card_event 下；兼容扁平结构（部分网关/版本直接放 event 下）
    const ev = body?.event?.template_card_event || body?.event || {};
    const reqId = callbackReqId(headers);
    const chatKey = chatKeyOf(body);
    const taskId = String(ev.task_id ?? '').trim();
    const eventKey = String(ev.event_key ?? '').trim();
    const idx = optionIndexOfButtonKey(eventKey);
    this.log.info(
      `[${rt.meta.name}] 卡片点击事件：chat=${chatKey || '?'} · task_id=${maskId(taskId, 8, 4)} · event_key=${eventKey || '?'}`
      + `${body?.chattype === 'group' ? ' · 群聊' : ''}`,
    );
    if (idx < 0) return;   // 不是我们发出的选项按钮（如 action_menu 等），忽略

    const rec = chatKey ? (rt.pendingCards?.get(chatKey) || null) : null;
    // 没登记（插件重启丢失 / 已被点过 / chatKey 不匹配）→ 只更新卡片，不重复投递
    const alreadyPicked = rec ? String(rec.task_id) !== taskId || rec.picked : true;
    const opt = rec?.options?.[idx];
    const label = opt ? String(opt.label ?? opt.id ?? '').trim() : `选项${idx + 1}`;
    const clicker = String(body?.from?.userid ?? '').trim();

    // 1) 更新卡片给用户即时反馈（5 秒约束内）
    if (reqId) {
      // taskId 必须透传：企微靠 update_template_card 里的 task_id 定位原卡，缺失会报 invalid Request Parameter
      const card = buildQuestionCardPicked(label, rec?.question, taskId);
      const r = await rt.conn?.updateCard?.(reqId, card);
      if (r && !r.ok) this.log.warn(`[${rt.meta.name}] 更新卡片失败：${r.errmsg ?? r.errcode}`);
    }

    if (alreadyPicked || !rec) {
      this.log.info(`[${rt.meta.name}] 卡片 ${maskId(taskId, 8, 4)} 无待投递记录或已点过，忽略重复点击。`);
      return;
    }

    // 2) 标记已选 + 异步把选择作为用户消息投回 Orca 会话（不等回合）
    rec.picked = true;
    rt.pendingCards.set(chatKey, rec);
    const sessionId = String(rec.sessionId || '');
    if (!sessionId) {
      this.log.warn(`[${rt.meta.name}] 卡片记录缺 sessionId，无法回投 Orca 会话（${chatKey}）。`);
      return;
    }
    // 组装投递文本：普通用户回复编号的等价物，Claude 能对上选项；群聊带点击者身份
    const choiceText = `（已点选企微卡片）选择：${idx + 1}. ${label}`
      + (clicker && chatTypeOf(chatKey) === 'group' ? `\n（点击者：${clicker}）` : '');
    const skipItemId = String(rec.itemId || '');
    this.#sendChoiceToOrca(rt, chatKey, sessionId, choiceText, label, skipItemId).catch((err) => {
      this.log.error(`[${rt.meta.name}] 卡片选择回投 Orca 失败：${formatError(err)}`);
    });
  }

  /** 把卡片选择作为一条用户消息 send 进 Orca 会话，然后等待这一轮的新回复并回传企微。 */
  async #sendChoiceToOrca(rt, chatKey, sessionId, choiceText, label, skipItemId = '') {
    const sent = await sendOrcaMessage(sessionId, choiceText);
    if (!sent.ok) {
      this.log.error(`[${rt.meta.name}] 选项回投 send 失败：${redact(sent.error)}`);
      await this.#sendToChat(rt, chatKey, `⚠️ 你的选择「${label}」没能投回 Orca 会话，请在 Orca 界面里继续操作。`);
      return;
    }
    this.log.info(`[${rt.meta.name}] 已把卡片选择回投 Orca 会话（${chatKey} · 会话 ${sessionId.slice(0, 8)}…）`);
    const result = await waitForAnswer(sessionId, { timeoutMs: this.settings.requestTimeoutSec * 1000, skipItemId, baselineSequence: sent.baselineSequence });
    if (result.ok) {
      const r = await this.#sendAnswer(rt, chatKey, result.answer, { sessionId });
      if (r.ok) this.log.info(`[${rt.meta.name}] 卡片选择后的回复已回传（${r.card ? '又是问题卡片' : '文本'} · ${chatKey}）`);
      else this.log.error(`[${rt.meta.name}] 卡片选择后的回复回传失败：${redact(r.error)}`);
    } else {
      await this.#sendToChat(rt, chatKey, `❌ 处理你的选择「${label}」失败：${redact(result.error).slice(0, 500)}`);
    }
  }

  async #seenOnce(rt, msgid) {
    if (!msgid) return true;
    if (rt.dedupe.has(msgid)) return false;
    rt.dedupe.set(msgid, this.now());
    // 持久化：整表写回（表很小，且只在收到消息时变化）
    try {
      // 注意不要用 id 当变量名：它会在 async 函数里遮蔽调用方（宿主）的 id
      const rows = [...rt.dedupe.entries()]
        .filter(([, ts]) => this.now() - ts <= SECRET_RETENTION_MS)
        .slice(-500);
      for (const [key, ts] of rt.dedupe) if (this.now() - ts > SECRET_RETENTION_MS) rt.dedupe.delete(key);
      await this.orca.storage.set(K.DEDUPE_PREFIX + rt.meta.id, rows);
    } catch (err) {
      this.log.warn(`[${rt.meta.name}] 去重表持久化失败：${formatError(err)}`);
    }
    return true;
  }

  /** 启动时把持久化的去重表读回来（最多 24h）。 */
  async loadDedupe(rt) {
    if (rt.dedupeLoaded) return true;
    rt.dedupeLoaded = true;
    try {
      const rows = await this.orca.storage.get(K.DEDUPE_PREFIX + rt.meta.id);
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (Array.isArray(row) && typeof row[0] === 'string' && Number.isFinite(row[1])) {
            if (this.now() - row[1] <= SECRET_RETENTION_MS) rt.dedupe.set(row[0], row[1]);
          }
        }
      }
    } catch { /* ignore */ }
    return true;
  }

  // ------------------------------------------------------------ 派发

  /**
   * 从队列里取出可派发的项并逐条派发（并发受 settings.queueConcurrency 限制）。
   * 连接不在线时绝不派发：否则 Bot 处理完后结果发不回企微。
   * 待派发项由 ONLINE 回调与 1s 补派发定时器接手。
   */
  async drain(rt) {
    if (this.stopped) return;
    if (!rt.conn?.online) return;
    rt.queue.concurrency = this.settings.queueConcurrency;
    await this.loadDedupe(rt);
    const items = rt.queue.takeDispatchable();
    for (const item of items) {
      this.dispatchOne(rt, item.request_id).catch((err) => {
        this.log.error(`[${rt.meta.name}] 派发 ${item.request_id.slice(0, 12)}… 异常：${formatError(err)}`);
        this.finishItem(rt, item.request_id, { notifyText: `⚠️ 无法把消息交给 Orca Bot：${formatError(err)}` });
      });
    }
  }

  async dispatchOne(rt, requestId) {
    const item = rt.queue.byRequestId(requestId);
    if (!item || item.state !== 'pending') return;
    const mode = rt.meta.dispatchMode || 'cloud';
    // 本地模式：不经 Orca Cloud，直接 spawn 非交互 CLI agent，过程实时回企微
    if (mode === 'local') {
      await this.#dispatchLocal(rt, requestId);
      return;
    }
    // Orca 托管模式：在 Orca worktree 上开/续 claude chat 会话，界面可见
    if (mode === 'orca') {
      await this.#dispatchOrca(rt, requestId);
      return;
    }
    if (!rt.webhookUrl) {
      this.log.error(`[${rt.meta.name}] Webhook URL 缺失，${requestId.slice(0, 12)}… 直接失败。`);
      await this.finishItem(rt, requestId, { notifyText: '⚠️ 无法把消息交给 Orca Bot：该连接没有配置 Webhook URL' });
      return;
    }
    rt.queue.markDispatching(requestId);
    item.bot_label = item.bot_label || rt.meta.botName || rt.meta.name;
    const payload = buildDispatchPayload(item, await this.#historyFor(rt, item.chat_key));
    const result = await postToBotWebhook(rt.webhookUrl, payload, {
      fetchImpl: this.fetchImpl,
      onAttempt: (n, total) => {
        if (n > 1) this.log.warn(`[${rt.meta.name}] webhook 第 ${n}/${total} 次尝试（${requestId.slice(0, 12)}…）`);
      },
    });
    if (result.ok) {
      rt.queue.markDispatched(requestId);
      this.log.info(`[${rt.meta.name}] 已派发给 Orca Bot「${rt.meta.botName}」：${requestId.slice(0, 12)}…（${item.chat_key}）`);
      this.#broadcastStatus();
      return;
    }
    this.log.error(`[${rt.meta.name}] ${describeDispatchResult(result, rt.webhookUrl)}`);
    await this.finishItem(rt, requestId, {
      notifyText: `⚠️ 无法把消息交给 Orca Bot：${redact(result.error)}`,
    });
  }

  /**
   * 本地派发：spawn 非交互 Claude Code，stdout 的 JSON 事件流逐条解析，
   * 过程（assistant 文本 / tool_use）节流后推企微，result 作为最终答复。
   * 全程不依赖 Orca Cloud —— 内网可用。
   */
  async #dispatchLocal(rt, requestId) {
    const item = rt.queue.byRequestId(requestId);
    if (!item || item.state !== 'pending') return;
    if (!rt.conn?.online) return;                    // 离线等 ONLINE 回调再补派
    rt.queue.markDispatching(requestId);
    const history = await this.#historyFor(rt, item.chat_key);
    const extraArgs = splitList(this.settings.agentExtraArgs).map((s) => s.trim()).filter(Boolean);
    // 连接级覆盖优先，其次全局；agentCwd 全局、连接级 orcaWorktree 兜底
    const worktree = rt.meta.orcaWorktree || this.settings.orcaWorktree;
    // 过程推送节流：每 15 秒最多一条，避免刷屏
    let lastPush = 0;
    const throttled = (text) => {
      const now = this.now();
      if (now - lastPush < 15_000) return;
      lastPush = now;
      this.#sendToChat(rt, item.chat_key, `⏳ ${String(text).slice(0, 800)}`).catch(() => {});
    };
    const localAgent = normalizeLocalAgent(rt.meta.localAgent);
    this.log.info(`[${rt.meta.name}] 本地派发 ${requestId.slice(0, 12)}… → ${localAgent === 'codex' ? 'codex exec' : 'claude -p'}（${item.chat_key}）`);
    const runner = this.agentRunner ?? runLocalAgent;
    const result = await runner({
      text: item.text,
      history,
      // 工作目录优先级：显式 agentCwd > orcaWorktree 里的路径（path: 前缀或 id:repo::path 的 :: 后段）> 插件目录
      cwd: this.settings.agentCwd || worktreePathOf(worktree) || __dirname,
      model: this.settings.agentModel,
      bin: this.settings.agentBin,
      agent: localAgent,
      extraArgs,
      timeoutMs: this.settings.requestTimeoutSec * 1000,
      onProgress: throttled,
    });
    if (result.ok) {
      const answer = result.answer.trim() || '（agent 已完成，但没有返回内容）';
      const r = await this.#sendToChat(rt, item.chat_key, answer);
      if (r.ok) {
        rt.queue.remove(requestId);
        rt.progressAt.delete(requestId);
        this.#rememberTombstone(requestId);
        await this.#appendHistory(rt, item.chat_key, { user: item.text, assistant: answer, at: item.received_at });
        this.log.info(`[${rt.meta.name}] 本地 agent 完成 ${requestId.slice(0, 12)}…（${answer.length} 字）`);
      } else {
        this.log.error(`[${rt.meta.name}] 回传企微失败，等超时处理：${redact(r.error)}`);
      }
    } else {
      this.log.error(`[${rt.meta.name}] 本地 agent 失败 ${requestId.slice(0, 12)}…：${redact(result.error)}`);
      await this.finishItem(rt, requestId, { notifyText: `❌ 处理失败：${redact(result.error).slice(0, 1000)}` });
    }
    this.#broadcastStatus();
    this.drain(rt).catch(() => {});
  }

  /**
   * Orca 托管派发：企微消息投到 Orca worktree 上的 chat 会话（Claude 或 Codex，界面可见、可持续对话）。
   * 每个企微会话（chat_key）绑定一个 Orca 会话 id；上下文由 Orca 会话原生维护，不拼 history。
   */
  async #dispatchOrca(rt, requestId) {
    const item = rt.queue.byRequestId(requestId);
    if (!item || item.state !== 'pending') return;
    if (!rt.conn?.online) return;                    // 离线等 ONLINE 回调再补派
    rt.queue.markDispatching(requestId);
    // 连接级覆盖优先，其次全局（多企微 bot 各绑各的 worktree / 会话）
    const orcaAgent = normalizeOrcaAgent(rt.meta.orcaAgent);
    const worktree = rt.meta.orcaWorktree || this.settings.orcaWorktree || undefined;
    // 显式绑定已有会话（orcaSession）：所有企微会话都发到这一个 Orca 会话，忽略按 chatKey 的自动映射
    const pinnedSession = rt.meta.orcaSession || this.settings.orcaSession || '';
    let lastPush = 0;
    const throttled = (text) => {
      const now = this.now();
      if (now - lastPush < 15_000) return;
      lastPush = now;
      this.#sendToChat(rt, item.chat_key, `⏳ ${String(text).slice(0, 800)}`).catch(() => {});
    };
    this.log.info(`[${rt.meta.name}] Orca 派发 ${requestId.slice(0, 12)}… → worktree ${worktree || '(默认)'}${pinnedSession ? ` · 绑定会话 ${pinnedSession.slice(0, 8)}…` : ` · ${orcaAgent === 'codex' ? 'Codex' : 'Claude'}`}（${item.chat_key}）`);
    // DB 里上一张卡的 resolution 未翻转（企微点选不影响 Orca 界面状态）时，新消息轮询也会
    // 读到它 —— 跳过已发过卡的 itemId，否则会用同一 task_id 重发，企微报 taskid has existed
    const alreadyCardItemId = String(rt.pendingCards?.get(item.chat_key)?.itemId || '');
    const result = await dispatchOrca({
      text: item.text,
      chatKey: item.chat_key,
      sessions: pinnedSession ? this.#pinnedSessions(pinnedSession) : await this.#orcaSessions(rt),
      worktree,
      agent: orcaAgent,
      model: this.settings.agentModel,
      // agentBin 是本地模式的 claude 路径；orca 模式必须用 Orca CLI（默认安装路径/ORCA_CLI_BIN），不能混用
      bin: '',
      timeoutMs: this.settings.requestTimeoutSec * 1000,
      onProgress: throttled,
      skipItemId: alreadyCardItemId,
    });
    if (result.ok) {
      const answer = result.answer;
      const isQuestion = !!(answer && typeof answer === 'object' && answer.__question);
      const display = isQuestion ? formatQuestionPrompt(answer.__question.text, answer.__question.options)
        : (String(answer).trim() || '（Orca 会话已完成，但没有返回内容）');
      const r = await this.#sendAnswer(rt, item.chat_key, answer, { sessionId: result.sessionId });
      if (r.ok) {
        rt.queue.remove(requestId);
        this.#rememberTombstone(requestId);
        // 上下文由 Orca 会话原生维护：不把轮次写进插件自己的 history，避免双份上下文
        this.log.info(`[${rt.meta.name}] Orca 会话完成 ${requestId.slice(0, 12)}…（${isQuestion ? '问题卡片' : `${display.length} 字`}${result.created ? ' · 新建会话' : ''}）`);
      } else {
        this.log.error(`[${rt.meta.name}] 回传企微失败，等超时处理：${redact(r.error)}`);
      }
    } else {
      this.log.error(`[${rt.meta.name}] Orca 派发失败 ${requestId.slice(0, 12)}…：${redact(result.error)}`);
      await this.finishItem(rt, requestId, { notifyText: `❌ 处理失败：${redact(result.error).slice(0, 1000)}` });
    }
    this.#broadcastStatus();
    this.drain(rt).catch(() => {});
  }

  /** 连接级 Orca 会话映射（chat_key → orca_session_id），持久化到 storage。 */
  async #orcaSessions(rt) {
    if (!rt.orcaSessions) {
      rt.orcaSessions = new Map();
      try {
        const saved = await this.orca.storage.get(K.ORCA_SESSIONS_PREFIX + rt.meta.id);
        if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
          for (const [k, v] of Object.entries(saved)) rt.orcaSessions.set(k, String(v));
        }
      } catch (err) {
        this.log.warn(`[${rt.meta.name}] 读取 Orca 会话映射失败：${formatError(err)}`);
      }
      // 包装 set：写入时顺手持久化
      const rawSet = rt.orcaSessions.set.bind(rt.orcaSessions);
      rt.orcaSessions.set = (k, v) => {
        rawSet(k, v);
        this.orca.storage.set(K.ORCA_SESSIONS_PREFIX + rt.meta.id, jsonSafe(Object.fromEntries(rt.orcaSessions))).catch(() => {});
      };
    }
    return rt.orcaSessions;
  }

  /**
   * 显式绑定会话：所有 chatKey 都命中同一个 Orca 会话 id。
   * 只覆写 get/set —— dispatchOrca 内部的 sessions.get(chatKey) 永远返回绑定 id，
   * sessions.set 写回操作变为 no-op（绑定模式下自动映射无意义，也不污染 storage）。
   */
  #pinnedSessions(sessionId) {
    return {
      get: () => sessionId,
      set: () => {},
    };
  }

  /** 结束一条请求：出队 → 可选通知企微 → 派发下一条。 */
  async finishItem(rt, requestId, { notifyText = '', logText = '' } = {}) {
    const item = rt.queue.byRequestId(requestId);
    if (!item) return;
    rt.queue.remove(requestId);
    if (logText) this.log.info(`[${rt.meta.name}] ${logText}`);
    if (notifyText) await this.#sendToChat(rt, item.chat_key, notifyText);
    this.#broadcastStatus();
    this.drain(rt).catch(() => {});
  }

  // ------------------------------------------------------------ 会话历史

  /** 读取该连接某个企微会话的历史轮次（懒加载，插件重启后从 storage 恢复）。 */
  async #historyTable(rt) {
    if (rt.history instanceof Map) return rt.history;
    const table = new Map();
    try {
      const saved = await this.orca.storage.get(K.HISTORY_PREFIX + rt.meta.id);
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        for (const [chatKey, rounds] of Object.entries(saved)) table.set(chatKey, normalizeRounds(rounds));
      }
    } catch (err) {
      this.log.warn(`[${rt.meta.name}] 读取会话历史失败：${formatError(err)}`);
    }
    rt.history = table;
    return table;
  }

  /** 供自测用：直接追加一轮历史。 */
  async appendHistoryFor(rt, chatKey, round) {
    return this.#appendHistory(rt, chatKey, round);
  }

  /** 供自测/面板用：某会话当前的 history 数组。 */
  async historyPayloadFor(rt, chatKey) {
    return this.#historyFor(rt, chatKey);
  }

  async #historyFor(rt, chatKey) {
    const table = await this.#historyTable(rt);
    return buildHistory(table.get(chatKey) ?? []);
  }

  /** 追加一轮历史并持久化（按连接隔离）。失败不影响主流程。 */
  async #appendHistory(rt, chatKey, { user = '', assistant = '', at } = {}) {
    if (!rt || !chatKey) return;
    if (!user && !assistant) return;
    const table = await this.#historyTable(rt);
    table.set(chatKey, appendRound(table.get(chatKey) ?? [], { user, assistant, at: at || isoNow(this.now()) }));
    try {
      await this.orca.storage.set(K.HISTORY_PREFIX + rt.meta.id, jsonSafe(Object.fromEntries(table)));
    } catch (err) {
      this.log.warn(`[${rt.meta.name}] 保存会话历史失败：${formatError(err)}`);
    }
  }

  #itemByRequestId(requestId) {
    for (const rt of this.conns.values()) {
      const item = rt.queue.byRequestId(requestId);
      if (item) return { rt, item };
    }
    return null;
  }

  // ------------------------------------------------------------ MCP 回调

  /** 登记墓碑：已成功回传的 request_id 在 TTL 内重复回传返回幂等 200。 */
  #rememberTombstone(requestId, ttlMs = TOMBSTONE_TTL_MS) {
    if (!requestId) return;
    this.tombstones.set(requestId, this.now() + ttlMs);
  }

  /** 有墓碑 → true（重复回传）。顺手清理过期墓碑。 */
  #isTombstoned(requestId) {
    const exp = this.tombstones.get(requestId);
    if (exp === undefined) return false;
    if (exp > this.now()) return true;
    this.tombstones.delete(requestId);
    return false;
  }

  async onProgress({ request_id, text, stage }) {
    const hit = this.#itemByRequestId(request_id);
    if (!hit) {
      if (this.#isTombstoned(request_id)) return { ok: true, extra: { duplicate: true, pushed: false } };
      return { ...UNKNOWN_REQUEST };
    }
    const { rt } = hit;
    const label = stage ? `[${String(stage).slice(0, 40)}] ` : '';
    this.log.info(`[${rt.meta.name}] 进度 ${request_id.slice(0, 12)}…：${label}${redact(String(text ?? '').slice(0, 300))}`);
    if (!this.settings.pushProgress) return { ok: true, extra: { pushed: false } };
    const last = rt.progressAt.get(request_id) ?? 0;
    if (this.now() - last < PROGRESS_THROTTLE_MS) return { ok: true, extra: { pushed: false, throttled: true } };
    rt.progressAt.set(request_id, this.now());
    const body = `⏳ ${label}${String(text ?? '').slice(0, 3800)}`;
    await this.#sendToChat(rt, hit.item.chat_key, body);
    return { ok: true, extra: { pushed: true } };
  }

  /**
   * 先发企微、成功后才出队并记墓碑。
   * 发送失败时保留队列项（仍为 dispatched）并返回 502，让 MCP 把错误显示给 Bot；
   * 后续超时巡检会再给用户发「⏱️ 处理超时，请重试」。
   */
  async onComplete({ request_id, answer }) {
    const hit = this.#itemByRequestId(request_id);
    if (!hit) {
      if (this.#isTombstoned(request_id)) return { ok: true, extra: { duplicate: true } };
      return { ...UNKNOWN_REQUEST };
    }
    const { rt, item } = hit;
    await this.loadDedupe(rt);
    const text = String(answer ?? '').trim() || '（Bot 没有返回内容）';
    // 分段只在连接层的 sendMarkdown 里做一次（那里会标 (i/n)），这里传原文
    this.log.info(`[${rt.meta.name}] 回传结果 ${request_id.slice(0, 12)}…（${text.length} 字）`);
    const r = await this.#sendToChat(rt, item.chat_key, text);
    if (!r.ok) {
      const reason = redact(r.error || '未知原因');
      this.log.error(`[${rt.meta.name}] 回传企微失败，答案已保留在队列里等超时处理：${reason}（${item.chat_key}）`);
      return { ok: false, status: 502, error: `回传企微失败：${reason}` };
    }
    rt.queue.remove(request_id);
    rt.progressAt.delete(request_id);
    this.#rememberTombstone(request_id);
    // 只有真正送达企微的轮次才进上下文
    await this.#appendHistory(rt, item.chat_key, { user: item.text, assistant: text, at: item.received_at });
    this.#broadcastStatus();
    this.drain(rt).catch(() => {});
    return { ok: true };
  }

  async onFail({ request_id, error }) {
    const hit = this.#itemByRequestId(request_id);
    if (!hit) {
      if (this.#isTombstoned(request_id)) return { ok: true, extra: { duplicate: true } };
      return { ...UNKNOWN_REQUEST };
    }
    const { rt, item } = hit;
    const msg = `❌ 处理失败：${redact(String(error ?? '未知错误').slice(0, 2000))}`;
    this.log.warn(`[${rt.meta.name}] 请求失败 ${request_id.slice(0, 12)}…：${redact(String(error ?? ''))}`);
    const r = await this.#sendToChat(rt, item.chat_key, msg);
    if (!r.ok) {
      const reason = redact(r.error || '未知原因');
      this.log.error(`[${rt.meta.name}] 失败提示发送失败，队列项保留等超时处理：${reason}（${item.chat_key}）`);
      return { ok: false, status: 502, error: `回传企微失败：${reason}` };
    }
    rt.queue.remove(request_id);
    rt.progressAt.delete(request_id);
    this.#rememberTombstone(request_id);
    // 失败轮次只记用户的话，避免把错误文案当成 Bot 的回答
    await this.#appendHistory(rt, item.chat_key, { user: item.text, at: item.received_at });
    this.#broadcastStatus();
    this.drain(rt).catch(() => {});
    return { ok: true };
  }

  // ------------------------------------------------------------ 巡检：超时 / 清理

  async sweep() {
    const timeoutMs = this.settings.requestTimeoutSec * 1000;
    for (const rt of this.conns.values()) {
      for (const it of rt.queue.expired(timeoutMs)) {
        this.log.warn(`[${rt.meta.name}] 请求超时（${this.settings.requestTimeoutSec}s）：${it.request_id.slice(0, 12)}…`);
        await this.finishItem(rt, it.request_id, { notifyText: '⏱️ 处理超时，请重试' });
      }
      // 去重表：超过 24h 的丢掉
      const t = this.now();
      for (const [id, ts] of rt.dedupe) if (t - ts > SECRET_RETENTION_MS) rt.dedupe.delete(id);
      for (const [id, ts] of rt.progressAt) if (t - ts > timeoutMs) rt.progressAt.delete(id);
    }
    const now = this.now();
    for (const [id, exp] of this.tombstones) if (exp <= now) this.tombstones.delete(id);
    this.#expireQrCredentials();
  }

  /** 扫码成功超过 10 分钟仍没保存：清掉会话与内存里的 secret。 */
  #expireQrCredentials() {
    const now = this.now();
    for (const [scode, sess] of this.qrSessions) {
      if (sess.status !== 'success' || !sess.successAt) continue;
      if (now - sess.successAt <= QR_CREDENTIAL_TTL_MS) continue;
      this.timers.clearInterval(sess.timer);
      sess.secret = '';
      sess.status = 'expired';
      sess.message = '扫码结果已超过 10 分钟未保存，请重新生成二维码。';
      this.qrSessions.delete(scode);
      this.log.warn('扫码凭证已过期（10 分钟内未保存），内存中的 Secret 已清除。');
    }
  }

  // ------------------------------------------------------------ 面板数据

  async snapshot() {
    const now = this.now();
    const rows = [];
    for (const rt of this.conns.values()) {
      const snap = rt.conn?.snapshot() ?? { status: CONN_STATUS.OFFLINE, statusLabel: statusLabel(CONN_STATUS.OFFLINE), detail: '', onlineAt: 0, lastActivityAt: 0 };
      rows.push({
        id: rt.meta.id,
        name: rt.meta.name,
        botIdMasked: maskId(rt.meta.botId),
        botName: rt.meta.botName,
        webhookHint: rt.meta.webhookHint || '',
        // 每条连接的派发配置（面板编辑表单回显用）
        dispatchMode: rt.meta.dispatchMode || 'cloud',
        localAgent: rt.meta.localAgent || 'claude',
        orcaAgent: rt.meta.orcaAgent || 'claude',
        orcaWorktree: rt.meta.orcaWorktree || '',
        orcaSession: rt.meta.orcaSession || '',
        hasSecret: Boolean(rt.secret ?? rt.meta.hasSecret),
        hasWebhook: Boolean(rt.webhookUrl),
        status: snap.status,
        statusLabel: snap.statusLabel,
        // detail：连接层状态原因与配置提醒合并展示
        detail: [snap.detail, rt.meta.detail].filter(Boolean).join(' · '),
        queue: rt.queue.pendingCount,
        inflight: rt.queue.inflightCount,
        lastActivityAt: snap.lastActivityAt || 0,
        lastActivityText: snap.lastActivityAt ? clockText(snap.lastActivityAt) : '—',
        onlineSince: snap.onlineAt ? clockText(snap.onlineAt) : '',
      });
    }
    const online = rows.filter((r) => r.status === CONN_STATUS.ONLINE).length;
    return {
      now,
      version: PLUGIN_VERSION,
      statusText: online > 0 ? `运行中 · 已连接 ${online} 个` : (rows.length ? '运行中 · 未连接' : '运行中 · 还没有连接'),
      online,
      total: rows.length,
      connections: rows,
      queuedTotal: rows.reduce((n, r) => n + r.queue, 0),
      inflightTotal: rows.reduce((n, r) => n + r.inflight, 0),
      settings: { ...this.settings },
      callbackPort: this.callback?.port ?? null,
      runtimePath: (() => { try { return mcpBridgePath(); } catch { return ''; } })(),
      logs: this.log.recent(50),
    };
  }

  #broadcastStatus() {
    try {
      this.orca?.panels?.post?.('wecom-bot-bridge.status', this.#statusOnly());
      this.#updateStatusBar();
    } catch { /* 无面板 */ }
  }

  #statusOnly() {
    const rows = [...this.conns.values()].map((rt) => ({
      id: rt.meta.id,
      status: rt.conn?.status ?? CONN_STATUS.OFFLINE,
      statusLabel: statusLabel(rt.conn?.status ?? CONN_STATUS.OFFLINE),
      queue: rt.queue.pendingCount,
      inflight: rt.queue.inflightCount,
    }));
    const online = rows.filter((r) => r.status === CONN_STATUS.ONLINE).length;
    return { online, total: rows.length, connections: rows };
  }

  #updateStatusBar() {
    const s = this.#statusOnly();
    const text = s.total === 0 ? 'Personal WeCom Bot for Orca: Offline' : `Personal WeCom Bot for Orca: ${s.online}/${s.total} 在线`;
    const tone = s.online > 0 ? 'success' : (s.total > 0 ? 'warning' : 'neutral');
    try {
      const p = this.orca?.host?.call?.('statusBar.update', { id: 'wecom-bridge-status', text, tone });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch { /* 老宿主没有该 API */ }
  }

  notify(title, body) {
    try {
      const p = this.orca?.host?.call?.('notifications.show', { title: `Personal WeCom Bot for Orca ${title}`, body: redact(String(body ?? '')) });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch { /* 忽略 */ }
  }

  // ------------------------------------------------------------ 面板操作

  /** 面板统一入口：name 只匹配 /^[A-Za-z0-9_.:-]{1,128}$/，返回值必须是纯 JSON。 */
  async handle(name, input) {
    switch (name) {
      case 'wecom-bot-bridge.state':
        return jsonSafe(await this.snapshot());
      case 'wecom-bot-bridge.logs':
        return { logs: this.log.recent(50) };
      case 'wecom-bot-bridge.qr.start':
        return jsonSafe(await this.startQr());
      case 'wecom-bot-bridge.qr.poll':
        return jsonSafe(await this.pollQr(input?.scode));
      case 'wecom-bot-bridge.qr.cancel':
        this.cancelQr(input?.scode);
        return { ok: true };
      case 'wecom-bot-bridge.conn.create':
        return jsonSafe(await this.createFromPanel(input ?? {}));
      case 'wecom-bot-bridge.conn.update':
        return jsonSafe(await this.updateConnection(input ?? {}));
      case 'wecom-bot-bridge.conn.remove':
        return jsonSafe(await this.removeConnection(input?.id));
      case 'wecom-bot-bridge.conn.connect':
        return jsonSafe(await this.connect(input?.id));
      case 'wecom-bot-bridge.conn.disconnect':
        return jsonSafe(this.disconnect(input?.id));
      case 'wecom-bot-bridge.conn.test':
        return jsonSafe(await this.testConnection(input?.id));
      case 'wecom-bot-bridge.settings.setAutoConnect':
        return jsonSafe(await this.setAutoConnect(input?.value === true));
      case 'wecom-bot-bridge.settings.localAgent':
        return jsonSafe(await this.setLocalAgent(input ?? {}));
      case 'wecom-bot-bridge.settings.reloadGateway': {
        // gatewayUrl 变更后无法在已建连的 socket 上生效：重读设置并重连所有连接
        const settings = await this.reloadSettings('网关地址已更新');
        let reconnected = 0;
        for (const rt of this.conns.values()) {
          if (!rt.meta.hasSecret && !rt.secret) continue;
          this.disconnect(rt.meta.id);
          await this.connect(rt.meta.id).catch(() => {});
          reconnected += 1;
        }
        this.log.info(`已按新的 gatewayUrl（${settings.gatewayUrl || GATEWAY_DEFAULT}）重连 ${reconnected} 条连接。`);
        return { ok: true, gatewayUrl: settings.gatewayUrl || GATEWAY_DEFAULT, reconnected };
      }
      case 'wecom-bot-bridge.settings.reload': {
        const settings = await this.reloadSettings('面板请求重读设置');
        return { ok: true, settings };
      }
      case 'wecom-bot-bridge.settings.options':
        return jsonSafe(await this.#settingOptions(input));
      default:
        throw new Error(`未知的请求：${name}`);
    }
  }

  /** 面板下拉框数据源：模型列表 + worktree 列表（经 orca CLI 拉取，失败优雅降级为空）。 */
  async #settingOptions(input) {
    const t0 = Date.now();
    const options = { ok: true, models: [], worktrees: [], sessions: [] };
    const bin = resolveOrcaBin();
    if (!bin) {
      const cands = orcaBinCandidates().map((c) => `${c.source}=${c.path}${c.exists ? '' : '（不存在）'}`).join(' | ');
      this.log.warn(`[options] 未找到 orca CLI，候选：${cands}`);
      return options;
    }
    this.log.info(`[options] 使用 orca CLI：${bin}（输入 models=${input?.models === false ? 'false' : '全量'}）`);
    // agent models 命令在老版本 Orca 里不存在（Unknown command），首次失败后记住，本次会话不再重试
    if (input?.models !== false && this.#modelsCmdUnavailable) {
      this.log.info('[options] agent models 命令在此 Orca 版本不可用，已跳过。');
      input = { ...input, models: false };
    }
    // 三个 CLI 调用异步并行拉取（spawn 非阻塞），各 25s 超时
    const run = (args) => new Promise((resolve) => {
      let child;
      try {
        child = spawn(bin, args, { windowsHide: true, env: buildOrcaEnv() });
      } catch (err) {
        this.log.warn(`[options] orca CLI spawn 失败（${bin}）：${formatError(err)}`);
        resolve('');
        return;
      }
      let out = '';
      const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(''); }, 25_000);
      child.stdout?.on('data', (d) => { out += d; });
      child.on('error', (err) => {
        clearTimeout(timer);
        this.log.warn(`[options] orca CLI 启动失败（${bin}）：${formatError(err)}`);
        resolve('');
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          // CLI 失败时 stdout 是 {ok:false,error:{code,message}} 的 JSON（--json 模式），把内容打出来才能诊断
          const head = (out || '').trim().slice(0, 400);
          this.log.warn(`[options] orca CLI ${args.join(' ')} 退出码 ${code}：${head || '(无输出)'}`);
        } else {
          this.log.info(`[options] orca CLI ${args.join(' ')} 退出码 0，输出 ${out.length} 字符。`);
        }
        resolve(out);
      });
    });
    // models 慢（内部连网关拉清单，内网可能挂到超时）：不阻塞 worktrees/sessions，
    // 用 input.models === false 跳过（面板先拉快的两个，models 走后续单独请求）。
    const fetchModels = input?.models !== false;
    const [worktreesOut, agentsOut, modelsOut] = await Promise.all([
      run(['worktree', 'list', '--json']),
      run(['agent', 'list', '--json']),
      fetchModels ? run(['agent', 'models', '--json']) : Promise.resolve(''),
    ]);
    // CLI 失败时 --json 输出 {ok:false,error:{code,message}}，识别并打日志（避免静默变空数组）
    const peekCliError = (label, raw) => {
      if (!raw || !raw.trim()) return false;
      try {
        const p = JSON.parse(raw);
        if (p && p.ok === false && p.error?.message) {
          this.log.warn(`[options] ${label} 返回错误：${p.error.code || '?'} ${String(p.error.message).slice(0, 200)}`);
          return true;
        }
      } catch { /* 不是 JSON 错误对象 */ }
      return false;
    };
    peekCliError('worktree list', worktreesOut);
    peekCliError('agent list', agentsOut);
    if (fetchModels && peekCliError('agent models', modelsOut)) {
      // 老版本 Orca 没有 agent models 命令：记住，本次会话不再重试（下拉留空，用户可手填）
      try {
        const p = JSON.parse(modelsOut || '{}');
        if (p?.error?.code === 'invalid_argument' && /unknown command/i.test(String(p.error.message || ''))) {
          this.#modelsCmdUnavailable = true;
          this.log.warn('[options] 当前 Orca 版本不支持 agent models，模型下拉将保持为空（可手填）。');
        }
      } catch { /* ignore */ }
    }
    // 模型列表
    try {
      const parsed = JSON.parse(modelsOut || '{}');
      const rows = parsed?.result ?? [];
      for (const g of rows) {
        for (const mod of (g?.models ?? [])) {
          options.models.push({ id: mod.id, label: mod.label || mod.id, isDefault: !!mod.isDefault });
        }
      }
      options.models.sort((a, b) => (a.isDefault ? -1 : 0) - (b.isDefault ? -1 : 0) || a.label.localeCompare(b.label, 'zh'));
    } catch (err) { this.log.warn(`[options] models 解析失败：${formatError(err)}`); }
    // worktree 列表
    try {
      const parsed = JSON.parse(worktreesOut || '{}');
      const rows = parsed?.result?.worktrees ?? [];
      for (const wt of rows) {
        options.worktrees.push({ id: wt.id, name: wt.displayName || wt.path, path: wt.path || '' });
      }
    } catch (err) { this.log.warn(`[options] worktrees 解析失败：${formatError(err)}`); }
    // 会话列表（chat 类，列出全部 worktree 的会话，label 带 worktree 名——多连接可各绑不同 worktree 的会话）
    try {
      const parsed = JSON.parse(agentsOut || '{}');
      const agents = parsed?.result?.agents ?? [];
      this.log.info(`[options] agent list 原始条数 ${agents.length}（过滤 kind=chat & agent∈{claude,codex} 前）`);
      // worktree path → displayName（用前面拉到的列表；命中不到就显示目录名）
      const wtName = new Map();
      for (const w of options.worktrees) wtName.set(String(w.path || '').toLowerCase(), String(w.name || ''));
      for (const ag of agents) {
        if (ag.kind !== 'chat' || (ag.agent !== 'claude' && ag.agent !== 'codex')) continue;
        const agWt = String(ag.worktreeId || '');
        const agPath = worktreePathOf(agWt).toLowerCase();
        const wtLabel = wtName.get(agPath) || (agPath ? agPath.split(/[\\/]/).filter(Boolean).pop() : '');
        const title = String(ag.title || '').trim() || '(无标题)';
        options.sessions.push({
          id: ag.orcaSessionId,
          label: `${title} · ${String(ag.orcaSessionId).slice(0, 8)}${wtLabel ? ` · ${wtLabel}` : ''}${ag.agent === 'codex' ? ' · Codex' : ''}`,
          title,
          agent: ag.agent || '',
          state: ag.state || '',
          worktree: agWt,
        });
      }
      const runScore = (s) => (String(s?.state || '') === 'running' ? 0 : 1);
      options.sessions.sort((a, b) => runScore(a) - runScore(b) || a.label.localeCompare(b.label, 'zh'));
    } catch (err) { this.log.warn(`[options] sessions 解析失败：${formatError(err)}`); }
    this.log.info(`[options] 完成：worktrees ${options.worktrees.length} 条、sessions ${options.sessions.length} 条、models ${options.models.length} 条（耗时 ${Date.now() - t0}ms）`);
    return options;
  }

  /**
   * 面板「保存并连接」：扫码得到凭证时，secret 由 worker 按 scode 从内存取，
   * 不经面板回显；手动添加时用 input.secret。
   */
  async createFromPanel(input) {
    const patch = { ...input };
    if (input?.scode) {
      const cred = this.takeQrCredential(input.scode);
      if (!cred) return { ok: false, errors: ['扫码结果已失效，请重新生成二维码。'] };
      patch.botId = cred.botId;
      patch.secret = cred.secret;
    }
    const r = await this.createConnection(patch);
    if (r.ok && input?.scode) this.cancelQr(input.scode, { silent: true });
    return r;
  }

  /** 找出已经占用同一个 webhook URL 的连接（避免一个 Orca Bot 被两个企微助手共用）。 */
  async #findDuplicateWebhook(url, exceptId) {
    const target = String(url ?? '').trim();
    if (!target) return null;
    for (const rt of this.conns.values()) {
      if (rt.meta.id === exceptId) continue;
      const existing = rt.webhookUrl || (await this.#readWebhook(rt.meta.id));
      if (existing && existing === target) return rt.meta.name;
    }
    return null;
  }

  async createConnection(input) {
    const { ok, errors, meta, secret, webhookUrl } = normalizeConnectionMeta(input, { isNew: true });
    if (!ok) return { ok: false, errors };
    if ([...this.conns.values()].some((rt) => rt.meta.botId === meta.botId)) {
      return { ok: false, errors: ['已存在使用同一 BotID 的连接。同一个企微机器人（同一条长连接）不能同时连在两处，请先删除旧连接。'] };
    }
    // 同一个 Orca Bot 允许多个企微助手接入（request_id 路由本身能区分），只做提醒不拦截
    const dupWebhook = await this.#findDuplicateWebhook(webhookUrl, meta.id);
    if (dupWebhook) {
      meta.detail = `同一 Orca Bot 已有另一条连接（${dupWebhook}），确认这是你要的。`;
      this.log.warn(`[${meta.name}] ${meta.detail}`);
    }
    await this.orca.secrets.set(K.SECRET_PREFIX + meta.id, secret);
    await this.orca.secrets.set(K.WEBHOOK_PREFIX + meta.id, webhookUrl);
    this.#secretCache.set(meta.id, secret);
    const rt = {
      meta,
      secret,
      webhookUrl,
      conn: null,
      queue: new Queue({
        connectionId: meta.id,
        concurrency: this.settings.queueConcurrency,
        now: this.now,
        persist: (items) => this.#persistQueue(meta.id, items),
      }),
      dedupe: new Map(),
      dedupeLoaded: true,
      progressAt: new Map(),
      pendingCards: new Map(),   // chatKey → {task_id, itemId, question, options, sessionId, sentAt}
    };
    this.conns.set(meta.id, rt);
    await this.#persistConnections();
    this.log.info(`[${meta.name}] 已创建连接：官机器人 ${maskId(meta.botId)} → Orca Bot「${meta.botName}」`);
    this.#broadcastStatus();
    await this.connect(meta.id);
    return { ok: true, id: meta.id };
  }

  async updateConnection(input) {
    const rt = this.conns.get(input?.id);
    if (!rt) return { ok: false, errors: ['连接不存在'] };
    const { ok, errors, meta, secret, webhookUrl } = normalizeConnectionMeta(input, { isNew: false, existing: rt.meta });
    if (!ok) return { ok: false, errors };
    if ([...this.conns.values()].some((o) => o.meta.id !== meta.id && o.meta.botId === meta.botId)) {
      return { ok: false, errors: ['另一个连接已经使用同一 BotID（同一条长连接不能同时连在两处）。'] };
    }
    if (webhookUrl) {
      // 同 webhook 复用只在面板上提示（同一 Orca Bot 可以服务多个企微助手）
      const dup = await this.#findDuplicateWebhook(webhookUrl, meta.id);
      if (dup) {
        meta.detail = `同一 Orca Bot 已有另一条连接（${dup}），确认这是你要的。`;
        this.log.warn(`[${meta.name}] ${meta.detail}`);
      } else if (rt.meta.detail && /同一 Orca Bot/.test(rt.meta.detail)) {
        delete meta.detail;
      }
    }
    if (secret) {
      await this.orca.secrets.set(K.SECRET_PREFIX + meta.id, secret);
      rt.secret = secret;
      this.#secretCache.set(meta.id, secret);
    }
    if (webhookUrl) {
      await this.orca.secrets.set(K.WEBHOOK_PREFIX + meta.id, webhookUrl);
      rt.webhookUrl = webhookUrl;
    }
    rt.meta = meta;
    await this.#persistConnections();
    this.log.info(`[${meta.name}] 连接配置已更新。`);
    if (rt.conn) {
      rt.conn.update({ botId: meta.botId, secret: rt.secret, label: meta.name });
    }
    this.#broadcastStatus();
    if (secret || input?.reconnect !== false) await this.connect(meta.id);
    return { ok: true, id: meta.id };
  }

  async removeConnection(id) {
    const rt = this.conns.get(id);
    if (!rt) return { ok: false, errors: ['连接不存在'] };
    try { rt.conn?.stop(); } catch { /* ignore */ }
    await this.orca.secrets.delete(K.SECRET_PREFIX + id).catch(() => {});
    await this.orca.secrets.delete(K.WEBHOOK_PREFIX + id).catch(() => {});
    await this.orca.storage.delete(K.QUEUE_PREFIX + id).catch(() => {});
    await this.orca.storage.delete(K.DEDUPE_PREFIX + id).catch(() => {});
    await this.orca.storage.delete(K.HISTORY_PREFIX + id).catch(() => {});
    await this.orca.storage.delete(K.ORCA_SESSIONS_PREFIX + id).catch(() => {});
    this.#secretCache.delete(id);
    this.conns.delete(id);
    await this.#persistConnections();
    this.log.info(`[${rt.meta.name}] 连接已删除（同时清除 Secret 与 Webhook URL）。`);
    this.#broadcastStatus();
    return { ok: true };
  }

  /** 发一条测试事件到该连接的 webhook，验证 automation 是否可用。 */
  async testConnection(id) {
    const rt = this.conns.get(id);
    if (!rt) return { ok: false, error: '连接不存在' };
    if (!rt.webhookUrl) return { ok: false, error: '该连接还没有 Webhook URL' };
    const payload = {
      request_id: `req_test_${this.now().toString(36)}`,
      connection_id: rt.meta.id,
      bot_label: rt.meta.botName || rt.meta.name,
      chat_key: 'single:__test__',
      chat_type: 'single',
      sender_id: '__test__',
      sender_name: 'Orca 面板测试',
      text: '这是一条来自 Orca 插件面板的连通性测试消息，无需回复。',
      received_at: new Date(this.now()).toISOString(),
    };
    const result = await postToBotWebhook(rt.webhookUrl, payload, { fetchImpl: this.fetchImpl });
    // 测试事件也会在 Bot 侧触发一次运行并调用 complete/fail：登记短期墓碑，避免 Bot 看到 404
    if (result.ok) this.#rememberTombstone(payload.request_id, TEST_TOMBSTONE_TTL_MS);
    const message = describeDispatchResult(result, rt.webhookUrl);
    this.log[result.ok ? 'info' : 'warn'](`[${rt.meta.name}] 测试：${message}`);
    return { ok: result.ok, message };
  }

  /**
   * 持久化 autoConnect：先写 Orca 设置（跨 worker 重启保留），失败时只改内存并提示。
   */
  async setAutoConnect(value) {
    const on = value === true;
    this.settings.autoConnect = on;
    let persisted = false;
    try {
      if (typeof this.orca?.settings?.set === 'function') {
        await this.orca.settings.set('autoConnect', on);
        persisted = true;
      }
    } catch (err) {
      this.log.warn(`保存设置 autoConnect 失败，仅本次运行有效：${formatError(err)}`);
    }
    this.log.info(`自动重连（autoConnect）已切换为${on ? '开' : '关'}${persisted ? '（已保存）' : '（未保存，重启后恢复默认）'}。`);
    this.#broadcastStatus();
    return { ok: true, value: on, persisted, settings: { ...this.settings } };
  }

  /**
   * 面板「保存本地模式设置」：派发模式 + 本地 agent 参数。
   * 逐项写 Orca 设置（跨重启保留），写失败只改内存。
   */
  async setLocalAgent(input = {}) {
    const keys = ['agentBin', 'agentModel', 'agentCwd', 'agentExtraArgs', 'orcaWorktree', 'orcaSession'];
    const patch = {};
    for (const k of keys) if (input[k] !== undefined) patch[k] = input[k];
    // 先改内存（normalize 保证合法值），再尝试持久化
    this.settings = { ...this.settings, ...normalizeSettings({ ...this.settings, ...patch }) };
    let persisted = false;
    try {
      if (typeof this.orca?.settings?.set === 'function') {
        for (const [k, v] of Object.entries(patch)) await this.orca.settings.set(k, v);
        persisted = true;
      }
    } catch (err) {
      this.log.warn(`保存本地模式设置失败，仅本次运行有效：${formatError(err)}`);
    }
    if (patch.agentBin !== undefined) {
      const bin = resolveLocalAgentBin('claude', patch.agentBin);
      this.log.info(bin ? `本地 agent：${bin}` : '本地 agent 未找到固定路径，将用 PATH 解析（Claude → claude，Codex → codex）。');
    }
    this.#broadcastStatus();
    return { ok: true, persisted, settings: { ...this.settings } };
  }

  // ------------------------------------------------------------ 扫码

  async startQr() {
    let r;
    try {
      r = await this.qr.requestQrCode({});
    } catch (err) {
      return { ok: false, error: `获取二维码失败：${formatError(err)}` };
    }
    if (!r.ok) return { ok: false, error: r.error };
    let svg;
    try {
      svg = qrToSvg(r.authUrl);
    } catch (err) {
      return { ok: false, error: `本地生成二维码失败：${formatError(err)}` };
    }
    this.cancelQr(undefined, { silent: true });
    const sess = {
      scode: r.scode,
      authUrl: r.authUrl,
      svg,
      startedAt: this.now(),
      status: 'init',
      message: '等待扫码…',
      botIdMasked: '',
      botId: '',
      secret: '',
      timer: null,
      polling: false,
    };
    sess.timer = this.timers.setInterval(() => { this.tickQr(r.scode).catch(() => {}); }, QR_POLL_INTERVAL_MS);
    sess.timer?.unref?.();
    this.qrSessions.set(r.scode, sess);
    this.log.info('已生成扫码二维码（有效期 5 分钟）。');
    return this.#qrPayload(sess);
  }

  async pollQr(scode) {
    this.#expireQrCredentials();
    const sess = this.qrSessions.get(String(scode ?? ''));
    if (!sess) return { ok: false, error: '扫码会话不存在或已过期，请重新生成二维码。' };
    return this.#qrPayload(sess);
  }

  cancelQr(scode, { silent = false } = {}) {
    const ids = scode ? [String(scode)] : [...this.qrSessions.keys()];
    for (const id of ids) {
      const sess = this.qrSessions.get(id);
      if (!sess) continue;
      this.timers.clearInterval(sess.timer);
      this.qrSessions.delete(id);
    }
    if (!silent && ids.length) this.log.info('已取消扫码会话。');
  }

  async tickQr(scode) {
    const sess = this.qrSessions.get(scode);
    if (!sess || sess.polling) return;
    if (this.now() - sess.startedAt > QR_TTL_MS) {
      sess.status = 'expired';
      sess.message = '二维码已过期（5 分钟），请重新生成。';
      this.timers.clearInterval(sess.timer);
      this.qrSessions.delete(scode);
      return;
    }
    sess.polling = true;
    try {
      const r = await this.qr.pollQrCode(scode, {});
      sess.status = r.status || sess.status;
      if (r.kind === 'success') {
        sess.status = 'success';
        sess.message = '扫码成功，请在 10 分钟内填写连接信息。';
        sess.botId = r.botId;
        sess.botIdMasked = maskId(r.botId);
        // secret 只放在 worker 内存里，等面板提交 create 时再由面板把 scode 交回来；
        // 成功后 10 分钟内可保存，超时由 sweep 清除（见 #expireQrCredentials）。
        sess.secret = r.secret;
        sess.successAt = this.now();
        this.timers.clearInterval(sess.timer);
        this.log.info(`扫码成功：官机器人 ${sess.botIdMasked}（Secret 不会回显，10 分钟内有效）。`);
      } else if (r.kind === 'init') {
        sess.message = '等待扫码…';
      } else if (r.kind === 'pending') {
        sess.message = '已扫码，请在企微里确认…';
      } else {
        sess.message = r.error || '扫码失败，请重新生成。';
        this.timers.clearInterval(sess.timer);
        this.qrSessions.delete(scode);
      }
    } catch (err) {
      sess.message = `轮询扫码状态失败，稍后自动重试：${formatError(err)}`;
    } finally {
      sess.polling = false;
    }
  }

  #qrPayload(sess) {
    // 扫码成功后倒计时切换成「凭证有效期」，方便面板提示用户尽快保存
    const deadline = sess.status === 'success' && sess.successAt
      ? sess.successAt + QR_CREDENTIAL_TTL_MS
      : sess.startedAt + QR_TTL_MS;
    const remain = Math.max(0, Math.round((deadline - this.now()) / 1000));
    return {
      ok: true,
      scode: sess.scode,
      svg: sess.svg,
      status: sess.status,
      message: sess.message,
      remainSec: remain,
      botIdMasked: sess.botIdMasked,
      // 只在成功后给面板一个「凭据句柄」：面板提交 create 时带 scode，worker 自己取 secret
      readyForSave: sess.status === 'success',
    };
  }

  /** 从扫码会话里取 secret（供 createConnection 用）。 */
  takeQrCredential(scode) {
    this.#expireQrCredentials();
    const sess = this.qrSessions.get(String(scode ?? ''));
    if (!sess || sess.status !== 'success' || !sess.secret) return null;
    return { botId: sess.botId, secret: sess.secret };
  }
}



// ---------------------------------------------------------------------------
// activate / deactivate
// ---------------------------------------------------------------------------

let CURRENT = null;

export default async function activate(orca) {
  const bridge = new Bridge({ orca });
  CURRENT = bridge;

  // 面板 → worker
  const names = [
    'wecom-bot-bridge.state',
    'wecom-bot-bridge.logs',
    'wecom-bot-bridge.qr.start',
    'wecom-bot-bridge.qr.poll',
    'wecom-bot-bridge.qr.cancel',
    'wecom-bot-bridge.conn.create',
    'wecom-bot-bridge.conn.update',
    'wecom-bot-bridge.conn.remove',
    'wecom-bot-bridge.conn.connect',
    'wecom-bot-bridge.conn.disconnect',
    'wecom-bot-bridge.conn.test',
    'wecom-bot-bridge.settings.reload',
    'wecom-bot-bridge.settings.setAutoConnect',
    'wecom-bot-bridge.settings.localAgent',
    'wecom-bot-bridge.settings.reloadGateway',
    'wecom-bot-bridge.settings.options',
  ];
  for (const name of names) {
    orca.panels.handle(name, async (input) => jsonSafe(await bridge.handle(name, input ?? {})));
  }

  // 命令
  try {
    orca.commands.register('wecom.bot.status', async () => {
      const s = await bridge.snapshot();
      const rows = s.connections.map((c) => `${c.name}: ${c.statusLabel}（队列 ${c.queue}）`).join('；');
      return `${s.statusText} · 回调端口 ${s.callbackPort ?? '未启动'} · ${rows || '还没有连接'} · MCP=${s.runtimePath}`;
    });
    orca.commands.register('wecom.bot.connect', async () => {
      const ids = [...bridge.conns.keys()];
      for (const id of ids) await bridge.connect(id).catch(() => {});
      return `已发起连接：${ids.length} 条`;
    });
    orca.commands.register('wecom.bot.disconnect', async () => {
      const ids = [...bridge.conns.keys()];
      for (const id of ids) bridge.disconnect(id);
      return `已断开：${ids.length} 条`;
    });
  } catch (err) {
    bridge.log.warn(`注册命令失败：${formatError(err)}`);
  }

  try {
    await bridge.start();
  } catch (err) {
    bridge.log.error(`插件启动失败：${formatError(err)}`);
  }
  return bridge;
}

export function deactivate() {
  const b = CURRENT;
  CURRENT = null;
  if (b) b.stop().catch(() => {});
}

// 测试与面板序列化用
export { Bridge as BridgeClass, statusLabel, CONN_STATUS };
