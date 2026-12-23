// 企业微信「API 模式智能机器人（长连接）」客户端。
//
// 协议事实（按企微官方 @wecom/aibot-node-sdk 与抓包行为校对）：
//   · 认证：{cmd:'aibot_subscribe', headers:{req_id}, body:{bot_id, secret}}
//   · 心跳：{cmd:'ping', headers:{req_id}}；服务端可能下发 {cmd:'ping'}，应回 pong
//   · 认证/心跳响应与各种回执**不带 cmd**，只有 {headers:{req_id}, errcode, errmsg}，
//     靠 req_id 前缀区分：aibot_subscribe* = 认证结果，ping* = 心跳回执，其余按发出时的 req_id 匹配
//   · 回调：{cmd:'aibot_msg_callback'|'aibot_event_callback', headers:{req_id}, body:{…}}
//   · 回复：{cmd:'aibot_respond_msg', headers:{req_id: 回调req_id}, body:{msgtype:'stream', stream:{id, content, finish}}}
//   · 主动推送：{cmd:'aibot_send_msg', headers:{req_id}, body:{chatid, msgtype:'markdown'|'text'|'template_card', ...}}
//     单聊与群聊都用 chatid（单聊填 userid），回执不返回 msgid；template_card 为模板卡片结构体
//   · 卡片点击事件：{cmd:'aibot_event_callback', event:{eventtype:'template_card_event', template_card_event:{event_key,task_id,...}}}
//     → 须在 5 秒内以 {cmd:'aibot_respond_update_msg', headers:{req_id: 事件req_id}, body:{response_type:'update_template_card', template_card}} 更新卡片
//   · 欢迎语：{cmd:'aibot_respond_welcome_msg', headers:{req_id: 事件req_id}, body:{msgtype:'text', text:{content}}}
//
// 本模块只做「一条连接」的收发与生命周期；消息业务（去重/排队/派发）在 main.mjs。

import { MiniWebSocket } from './ws-client.mjs';
import { formatError, splitText } from './util.mjs';

export const GATEWAY_DEFAULT = 'wss://openws.work.weixin.qq.com';

const SOCKET_OPEN = 1;
/** 主动推送（aibot_send_msg）等待回执的超时：长答案会拆成多条顺序发，不能拖太久。 */
export const SEND_ACK_TIMEOUT_MS = 2000;
/** 模板卡片单条发送，多等一会拿企微真实回执：errcode≠0 才能及时降级为文本（卡片收不到时不至于静默）。 */
export const SEND_CARD_ACK_TIMEOUT_MS = 5000;

/**
 * 主动推送的 chat_type：1 单聊（chatid=userid）2 群聊（chatid=群聊 id）。
 * 企微文档：0 或不填「优先按群聊处理」——单聊里会把 userid 当群聊 id 解析，
 * 模板卡片因此投递失败（用户侧「卡片收不到」）。所以必须显式传。
 */
export function normalizeChatType(chatType) {
  if (chatType === 1 || chatType === '1' || chatType === 'single') return 1;
  if (chatType === 2 || chatType === '2' || chatType === 'group') return 2;
  return 0;
}

export const CONN_STATUS = Object.freeze({
  OFFLINE: 'offline',         // 未连接
  CONNECTING: 'connecting',   // 建连/鉴权中
  ONLINE: 'online',           // 已认证
  AUTH_FAILED: 'auth_failed', // 凭证被拒
  RECONNECTING: 'reconnecting',
});

const STATUS_TEXT = {
  [CONN_STATUS.OFFLINE]: '离线',
  [CONN_STATUS.CONNECTING]: '连接中',
  [CONN_STATUS.ONLINE]: '在线',
  [CONN_STATUS.AUTH_FAILED]: '认证失败',
  [CONN_STATUS.RECONNECTING]: '重连中',
};

export function statusLabel(status) {
  return STATUS_TEXT[status] ?? status;
}

/**
 * 单条企微长连接。
 * 依赖注入：SocketImpl（WS 实现）、now、setTimeout/clearTimeout（自测可用假定时器）。
 */
export class WeComConn {
  constructor({
    connectionId,
    botId,
    secret,
    label = '',
    gateway = GATEWAY_DEFAULT,
    heartbeatMs = 30000,
    reconnectMaxMs = 60000,
    onCallback,
    onStatus,
    log,
    SocketImpl = MiniWebSocket,
    timers = { setTimeout: setTimeout, clearTimeout: clearTimeout, setInterval: setInterval, clearInterval: clearInterval },
  }) {
    this.connectionId = connectionId;
    this.botId = botId;
    this.secret = secret;
    this.label = label || connectionId;
    this.gateway = gateway || GATEWAY_DEFAULT;
    this.heartbeatMs = heartbeatMs;
    this.reconnectMaxMs = reconnectMaxMs;
    this.onCallback = onCallback ?? (() => {});
    this.onStatus = onStatus ?? (() => {});
    this.log = log ?? { info() {}, warn() {}, error() {} };
    this.SocketImpl = SocketImpl;
    this.timers = timers;

    this.status = CONN_STATUS.OFFLINE;
    this.detail = '';
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.hbTimer = null;
    this.hbMiss = 0;
    this.retryTimer = null;
    this.backoff = 1000;
    this.stopped = true;
    this.onlineAt = 0;
    this.lastActivityAt = 0;
  }

  get online() {
    return this.status === CONN_STATUS.ONLINE && this.ws?.readyState === SOCKET_OPEN;
  }

  start() {
    if (!this.stopped && (this.status === CONN_STATUS.CONNECTING || this.status === CONN_STATUS.ONLINE)) return;
    this.stopped = false;
    if (!this.botId || !this.secret) {
      this.#setStatus(CONN_STATUS.OFFLINE, '缺少 BotID 或 Secret，请编辑连接并重新保存');
      return;
    }
    this.#setStatus(CONN_STATUS.CONNECTING);
    this.#connect();
  }

  stop() {
    this.stopped = true;
    this.#clearTimers();
    this.#rejectPending('connection stopped');
    try { this.ws?.close(1000, 'stopped'); } catch { /* ignore */ }
    this.ws = null;
    this.#setStatus(CONN_STATUS.OFFLINE);
  }

  update({ botId, secret, label } = {}) {
    const changed = (botId && botId !== this.botId) || (secret && secret !== this.secret);
    if (botId) this.botId = botId;
    if (secret) this.secret = secret;
    if (label) this.label = label;
    return changed;
  }

  #setStatus(status, detail = '') {
    const before = this.status;
    this.status = status;
    this.detail = detail;
    if (status === CONN_STATUS.ONLINE) this.onlineAt = Date.now();
    if (before !== status || detail) {
      try { this.onStatus(status, detail); } catch { /* 状态回调异常不影响连接 */ }
    }
  }

  #connect() {
    if (this.stopped) return;
    let ws;
    try {
      ws = new this.SocketImpl(this.gateway);
    } catch (err) {
      this.#scheduleRetry(err);
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      this.hbMiss = 0;
      this.#send({
        cmd: 'aibot_subscribe',
        headers: { req_id: this.#reqId('aibot_subscribe') },
        body: { bot_id: this.botId, secret: this.secret },
      });
    };

    ws.onmessage = (ev) => {
      let frame;
      try {
        frame = JSON.parse(typeof ev?.data === 'string' ? ev.data : String(ev?.data ?? ''));
      } catch {
        return;
      }
      try { this.#onFrame(frame); } catch (err) {
        this.log.error(`[${this.label}] 处理企微帧失败：${formatError(err)}`);
      }
    };

    ws.onerror = () => { /* onclose 统一收尾 */ };

    ws.onclose = (ev) => {
      this.#clearHeartbeat();
      if (this.stopped) return;
      this.#setStatus(CONN_STATUS.RECONNECTING, `连接断开（code=${ev?.code ?? '?'}）`);
      this.#scheduleRetry(new Error(`closed code=${ev?.code ?? '?'}`));
    };
  }

  #onFrame(frame) {
    const cmd = frame?.cmd;
    const reqId = String(frame?.headers?.req_id ?? '');
    const { body, errcode, errmsg } = frame ?? {};

    // 1) 服务端推送
    if (cmd === 'aibot_msg_callback' || cmd === 'aibot_event_callback') {
      this.lastActivityAt = Date.now();
      const kind = cmd === 'aibot_msg_callback' ? 'message' : 'event';
      Promise.resolve(this.onCallback(kind, body, frame.headers ?? {}, this.connectionId))
        .catch((err) => this.log.error(`[${this.label}] 处理${kind === 'message' ? '消息' : '事件'}失败：${formatError(err)}`));
      return;
    }
    if (cmd === 'pong') { this.hbMiss = 0; return; }
    if (cmd === 'ping') {
      this.#send({ cmd: 'pong', headers: { req_id: this.#reqId('pong') } });
      return;
    }

    // 2) 无 cmd 的帧：靠 req_id 前缀区分
    if (!cmd) {
      if (reqId.startsWith('aibot_subscribe')) { this.#onAuth(errcode, errmsg); return; }
      if (reqId.startsWith('ping')) { this.hbMiss = 0; return; }
      this.#resolvePending(reqId, { errcode, errmsg, body });
      return;
    }

    // 3) 兼容个别人带 cmd 的订阅响应
    if (cmd === 'aibot_subscribe') { this.#onAuth(errcode, errmsg); return; }
    this.#resolvePending(reqId, { errcode, errmsg, body });
  }

  #resolvePending(reqId, result) {
    const done = this.pending.get(reqId);
    if (!done) return;
    this.pending.delete(reqId);
    done({ ...result, ok: (result.errcode ?? 0) === 0 });
  }

  #onAuth(errcode, errmsg) {
    if ((errcode ?? 0) === 0) {
      this.backoff = 1000;
      this.hbMiss = 0;
      this.lastActivityAt = Date.now();
      this.#setStatus(CONN_STATUS.ONLINE);
      this.log.info(`[${this.label}] 已连接企微长连接网关（官机器人 ${this.botId.slice(0, 4)}…）`);
      this.#startHeartbeat();
      return;
    }
    const detail = `${errcode ?? '?'} ${errmsg ?? ''}`.trim();
    this.#setStatus(CONN_STATUS.AUTH_FAILED, detail);
    this.log.error(`[${this.label}] 认证失败（${detail}）：请检查 BotID 与 Secret 是否属于同一个 API 模式机器人，且 Secret 未被重置。`);
    // 认证失败不自动重连，避免把企微打爆；用户改凭证或点「连接」后重新开始
    this.stop();
    this.#setStatus(CONN_STATUS.AUTH_FAILED, detail);
  }

  #startHeartbeat() {
    this.#clearHeartbeat();
    this.hbTimer = this.timers.setInterval(() => {
      if (this.ws?.readyState !== SOCKET_OPEN) return;
      if (this.hbMiss >= 3) {
        this.log.warn(`[${this.label}] 连续 3 次心跳无响应，主动重连`);
        try { this.ws.close(4000, 'hb-timeout'); } catch { /* ignore */ }
        return;
      }
      this.#send({ cmd: 'ping', headers: { req_id: this.#reqId('ping') } });
      this.hbMiss++;
    }, this.heartbeatMs);
    this.hbTimer?.unref?.();
  }

  #scheduleRetry(err) {
    if (this.stopped) return;
    const wait = this.backoff;
    this.log.warn(`[${this.label}] ${formatError(err)}；${wait}ms 后重连`);
    this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = this.timers.setTimeout(() => {
      this.backoff = Math.min(this.backoff * 2, this.reconnectMaxMs);
      this.#connect();
    }, wait);
    this.retryTimer?.unref?.();
  }

  #clearHeartbeat() {
    if (this.hbTimer) { this.timers.clearInterval(this.hbTimer); this.hbTimer = null; }
  }

  #clearTimers() {
    this.#clearHeartbeat();
    if (this.retryTimer) { this.timers.clearTimeout(this.retryTimer); this.retryTimer = null; }
  }

  #rejectPending(reason) {
    for (const [id, done] of this.pending) {
      this.pending.delete(id);
      try { done({ ok: false, errcode: -1, errmsg: reason }); } catch { /* ignore */ }
    }
  }

  #reqId(prefix = 'wecom-bot-bridge') {
    return `${prefix}-${Date.now()}-${++this.seq}`;
  }

  #send(obj) {
    if (this.ws?.readyState !== SOCKET_OPEN) return false;
    try { this.ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  #request(cmd, body, reqId, timeoutMs = 10000) {
    const id = reqId || this.#reqId();
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      const timer = this.timers.setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); resolve({ ok: false, errcode: -2, errmsg: 'timeout' }); }
      }, timeoutMs);
      timer?.unref?.();
      if (!this.#send({ cmd, headers: { req_id: id }, body })) {
        this.timers.clearTimeout(timer);
        this.pending.delete(id);
        resolve({ ok: false, errcode: -1, errmsg: 'socket not open' });
      }
    });
  }

  /** 回应用户这次消息（回执 / 失败提示都走这里，req_id 透传回调帧）。 */
  respond(reqId, content) {
    if (!reqId) return Promise.resolve({ ok: false, errcode: -3, errmsg: 'missing req_id' });
    return this.#request('aibot_respond_msg', {
      msgtype: 'stream',
      stream: { id: `stream-${reqId}`, content: String(content ?? '').slice(0, 4000), finish: true },
    }, reqId);
  }

  /**
   * 主动推送 markdown（单聊/群聊统一 chatid，由调用方给出）。
   * 内容超 4000 字符时按换行切成最多 5 段顺序发送，每段末尾标 (i/n)。
   * @param {object} [opts] { chatType: 1 单聊 | 2 群聊 }，显式指定避免企微把单聊 userid 当群聊解析
   */
  async sendMarkdown(chatid, content, { chatType = 0 } = {}) {
    if (!chatid) return { ok: false, errcode: -4, errmsg: 'missing chatid' };
    const segs = splitText(content);
    if (segs.length === 0) segs.push('（空内容）');
    const ct = normalizeChatType(chatType);
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      // 回执没有 errcode 就算发送成功；企微回执不保证及时，超时也视为已送达（不重发，避免重复）
      const r = await this.#request('aibot_send_msg', {
        chatid,
        ...(ct ? { chat_type: ct } : {}),
        msgtype: 'markdown',
        markdown: { content: seg },
      }, null, SEND_ACK_TIMEOUT_MS);
      if (r && r.ok === false && r.errcode === -2) {
        // 排障用：超时按已送达处理，但要留痕（不打内容、不打密钥）
        this.log.warn(
          `[${this.label}] aibot_send_msg 回执超时（${SEND_ACK_TIMEOUT_MS}ms）按已送达处理：`
          + `chatid=${chatid} · 第 ${i + 1}/${segs.length} 段 · ${seg.length} 字`,
        );
        continue;
      }
      if (r && r.ok === false) return r;
    }
    return { ok: true, segments: segs.length };
  }

  /**
   * 主动推送模板卡片（msgtype=template_card）。card 是 TemplateCard 结构体。
   * 卡片不可分段；回执超时按已送达处理（与 sendMarkdown 同策略，避免重发造成双卡片）。
   * @param {object} [opts] { chatType: 1 单聊 | 2 群聊 } —— 必须显式给，否则单聊卡片会被企微按群聊解析而投递失败
   * @returns {Promise<{ok:boolean, errcode?:number, errmsg?:string}>}
   */
  async sendCard(chatid, card, { chatType = 0 } = {}) {
    if (!chatid) return { ok: false, errcode: -4, errmsg: 'missing chatid' };
    if (!card || typeof card !== 'object') return { ok: false, errcode: -5, errmsg: 'invalid card' };
    const ct = normalizeChatType(chatType);
    const r = await this.#request('aibot_send_msg', {
      chatid,
      ...(ct ? { chat_type: ct } : {}),
      msgtype: 'template_card',
      template_card: card,
    }, null, SEND_CARD_ACK_TIMEOUT_MS);
    if (r && r.ok === false && r.errcode === -2) {
      this.log.warn(`[${this.label}] aibot_send_msg(template_card) 回执超时（${SEND_CARD_ACK_TIMEOUT_MS}ms）按已送达处理：chatid=${chatid}`);
      return { ok: true, timeout: true };
    }
    return r;
  }

  /**
   * 更新模板卡片：用户点击卡片按钮触发 template_card_event 后，须透传该事件帧的 req_id
   * 在 5 秒内调用。card 为更新后的 TemplateCard（response_type=update_template_card）。
   */
  updateCard(reqId, card) {
    if (!reqId) return Promise.resolve({ ok: false, errcode: -3, errmsg: 'missing req_id' });
    if (!card || typeof card !== 'object') return Promise.resolve({ ok: false, errcode: -5, errmsg: 'invalid card' });
    return this.#request('aibot_respond_update_msg', {
      response_type: 'update_template_card',
      template_card: card,
    }, reqId, 4500);
  }

  /** 进入会话欢迎语：必须用该事件帧的 req_id，且 5 秒内发出。 */
  respondWelcome(reqId, content) {
    if (!reqId) return Promise.resolve({ ok: false, errcode: -3, errmsg: 'missing req_id' });
    return this.#request('aibot_respond_welcome_msg', {
      msgtype: 'text',
      text: { content: String(content ?? '').slice(0, 1000) },
    }, reqId, 4500);
  }

  snapshot() {
    return {
      status: this.status,
      statusLabel: statusLabel(this.status),
      detail: this.detail,
      onlineAt: this.onlineAt,
      lastActivityAt: this.lastActivityAt,
    };
  }
}
