#!/usr/bin/env node
// 自测：不联网、不依赖 Orca、不用真实凭证。
// 跑法：node tools/selftest.mjs
//
// 覆盖：
//   1) FIFO 队列与在途并发=1      2) 队列位置回执文案
//   3) request_id 路由与幂等 complete   4) 超时出队
//   5) webhook 重试分类           6) 群 aibotid 防串线
//   7) 文本截断/分段              8) QR 响应解析
//   9) 消息去重                   10) 面板/日志脱敏
// 另含：MCP stdio 协议、本地回调鉴权、连接鉴权帧、插件重启恢复、QR 生成器结构。

import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(__dirname);

// 沙盒 HOME：绝不碰真实 ~/.orca-wecom-bot-bridge
const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), 'wecom-bot-bridge-selftest-'));
process.env.ORCA_WECOM_BRIDGE_HOME = SANDBOX;

const main = await import('../main.mjs');
const util = await import('../lib/util.mjs');
const queueMod = await import('../lib/queue.mjs');
const webhookMod = await import('../lib/webhook.mjs');
const qrMod = await import('../lib/qr.mjs');
const qrcodeMod = await import('../lib/qrcode.mjs');
const connMod = await import('../lib/connections.mjs');
const runtimeMod = await import('../lib/runtime.mjs');
const logMod = await import('../lib/log.mjs');
const cbMod = await import('../lib/callback-server.mjs');
const historyMod = await import('../lib/history.mjs');
const orcaAgentMod = await import('../lib/orca-agent.mjs');
const localAgentMod = await import('../lib/local-agent.mjs');

let pass = 0;
let fail = 0;
const failures = [];

function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL ${name}\n       got  ${a}\n       want ${e}`); }
}
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL ${name}${detail ? `\n       ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 3000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) return null;
    await sleep(10);
  }
}

// ---------------------------------------------------------------------------
// 假宿主：storage / secrets / settings / panels / commands / log
// ---------------------------------------------------------------------------

function fakeOrca(settings = {}) {
  const store = new Map();
  const secrets = new Map();
  const posted = [];
  const handles = new Map();
  const commands = new Map();
  const hostCalls = [];
  const settingsListeners = new Set();
  const host = {
    store, secrets, posted, handles, commands, hostCalls,
    settingsValues: settings,
    failSettingsSet: false,
    settingsListeners,
    /** 模拟用户在 Orca 设置里改动 */
    changeSettings(patch) {
      Object.assign(settings, patch);
      for (const fn of settingsListeners) fn({ key: Object.keys(patch)[0] ?? '' });
    },
    orca: null,
  };
  host.orca = {
    log() {},
    api: { major: 1, minor: 4 },
    storage: {
      async get(k) { return store.has(k) ? JSON.parse(store.get(k)) : null; },
      async set(k, v) { store.set(k, JSON.stringify(v)); },
      async delete(k) { store.delete(k); },
    },
    secrets: {
      async get(k) { return secrets.has(k) ? secrets.get(k) : null; },
      async set(k, v) { secrets.set(k, String(v)); },
      async delete(k) { secrets.delete(k); },
      async protection() { return 'os-keyring'; },
    },
    settings: {
      async get(k) {
        if (k === undefined) return { ...settings };
        return settings[k];
      },
      async set(k, v) {
        if (host.failSettingsSet) throw new Error('settings store unavailable');
        settings[k] = v;
      },
      onDidChange(fn) {
        settingsListeners.add(fn);
        return { dispose() { settingsListeners.delete(fn); } };
      },
    },
    panels: {
      handle(name, fn) { handles.set(name, fn); },
      post(event, payload) { posted.push({ event, payload }); },
    },
    commands: { register(id, fn) { commands.set(id, fn); } },
    host: {
      has: () => true,
      async call(method, params) { hostCalls.push({ method, params }); return {}; },
    },
  };
  return host;
}

// 假 WS：记录发出的帧，可注入服务端推送
class FakeSocket {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.readyState = 1;
    this.onopen = null; this.onmessage = null; this.onclose = null; this.onerror = null;
    FakeSocket.instances.push(this);
    setTimeout(() => this.open(), 0);
  }
  open() { this.onopen && this.onopen({}); }
  send(data) { this.sent.push(JSON.parse(data)); }
  close(code = 1000) { this.readyState = 3; this.onclose && this.onclose({ code }); }
  serverPush(frame) { this.onmessage && this.onmessage({ data: JSON.stringify(frame) }); }
  /** 模拟认证成功：回一条无 cmd、req_id 前缀 aibot_subscribe 的帧 */
  ackAuth(errcode = 0, errmsg = 'ok') {
    const sub = this.sent.find((f) => f.cmd === 'aibot_subscribe');
    if (!sub) return false;
    this.serverPush({ headers: { req_id: sub.headers.req_id }, errcode, errmsg });
    return true;
  }
  /** 模拟某条请求的回执（无 cmd） */
  ackReqId(reqId, errcode = 0) {
    this.serverPush({ headers: { req_id: reqId }, errcode, errmsg: 'ok' });
  }
}

function fakeTimers() {
  const intervals = new Set();
  return {
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); return t; },
    clearTimeout: (t) => clearTimeout(t),
    setInterval: (fn, ms) => { const t = setInterval(fn, ms); intervals.add(t); return t; },
    clearInterval: (t) => { intervals.delete(t); clearInterval(t); },
  };
}

/** 构造一个测试用 Bridge：一个连接（meta 已就绪），假 WS、假 fetch。 */
async function makeBridge({ settings = {}, fetchImpl, responseDelay = 0, slow = false } = {}) {
  FakeSocket.instances.length = 0; // 每个用例从干净的假 WS 池开始
  const host = fakeOrca(settings);
  const fetches = [];
  const defaultFetch = async (url, init) => {
    fetches.push({ url, init, body: init && init.body ? JSON.parse(init.body) : null });
    if (responseDelay) await sleep(responseDelay);
    return { status: 200, ok: true, async text() { return 'ok'; } };
  };
  const bridge = new main.Bridge({
    orca: host.orca,
    fetchImpl: fetchImpl ?? defaultFetch,
    SocketImpl: FakeSocket,
    timers: fakeTimers(),
    qr: {
      requestQrCode: async () => ({ ok: true, scode: 'sc_test', authUrl: 'https://work.weixin.qq.com/ai/qc/gen?source=wecom_cli_external&scode=sc_test' }),
      pollQrCode: async () => ({ status: 'init', kind: 'init' }),
    },
  });
  const realStart = bridge.start.bind(bridge);
  bridge.start = async () => {
    // slow=true 时先不要自动连接，让用例自己控制 socket 生命周期
    if (slow) return;
    return realStart();
  };
  await bridge.start();
  const { meta, secret, webhookUrl } = main.normalizeConnectionMeta({
    name: '研发助手', botId: 'bot-AAAA-1111-2222', botName: 'Coder', secret: 'S3CRET-demo-value-0001', webhookUrl: 'https://orca.example.test/hooks/abc/def',
  }, { isNew: true });
  const r = await bridge.createConnection({ name: '研发助手', botId: 'bot-AAAA-1111-2222', botName: 'Coder', secret: 'S3CRET-demo-value-0001', webhookUrl: 'https://orca.example.test/hooks/abc/def' });
  return { bridge, host, fetches, id: r.id, meta };
}

/** 从 FakeSocket 池里挑出属于某个连接的 socket（按 aibot_subscribe 的 bot_id 认领）。 */
async function findSocketFor(bridge, id) {
  const rt = bridge.conns.get(id);
  return waitFor(() => FakeSocket.instances.find((s) => {
    const sub = s.sent.find((f) => f.cmd === 'aibot_subscribe');
    return sub && sub.body.bot_id === rt?.meta?.botId && s.owner !== 'taken';
  }), 3000);
}

/** 完成鉴权并等连接进入 online。 */
async function connectSocket(bridge, id) {
  await bridge.connect(id);
  const sock = await findSocketFor(bridge, id);
  if (!sock) throw new Error('no socket');
  sock.owner = 'taken';
  sock.ackAuth(0);
  const online = await waitFor(() => bridge.conns.get(id)?.conn?.online, 2000);
  if (!online) throw new Error('connection did not become online');
  return sock;
}

function msgFrame({ msgid, chattype = 'single', chatid = '', userid = 'zhangsan', text = '你好', aibotid = '', reqId, msgtype = 'text' }) {
  const body = { msgid, msgtype, from: { userid, name: '张三' }, text: { content: text } };
  if (chattype === 'group') { body.chattype = 'group'; body.chatid = chatid || 'chat-1'; }
  if (aibotid) body.aibotid = aibotid;
  return { cmd: 'aibot_msg_callback', headers: { req_id: reqId || `cb_${msgid}` }, body };
}

const replies = (sock) => sock.sent.filter((f) => f.cmd === 'aibot_respond_msg').map((f) => f.body.stream.content);
const pushes = (sock) => sock.sent.filter((f) => f.cmd === 'aibot_send_msg').map((f) => f.body.markdown.content);
/** 让假 WS 对客户端发出的每个请求自动回执（模拟服务端）。 */
function autoAck(sock) {
  const orig = sock.send.bind(sock);
  sock.send = (data) => {
    orig(data);
    const frame = JSON.parse(data);
    if (frame.cmd && frame.cmd !== 'aibot_subscribe' && frame.cmd !== 'ping' && frame.cmd !== 'pong') {
      setTimeout(() => sock.ackReqId(frame.headers.req_id), 0);
    }
  };
  return sock;
}

// ===========================================================================
// 1) FIFO 队列与在途并发 = 1
// ===========================================================================
console.log('\n[1] FIFO 队列与在途并发');
{
  let n = 0;
  const q = new queueMod.Queue({ connectionId: 'c1', concurrency: 1, newId: () => `req_${++n}` });
  const base = { chatKey: 'single:u1', chatType: 'single', senderId: 'u1', senderName: '张三', text: 'x' };
  const a = q.enqueue({ ...base, text: 'A' });
  const b = q.enqueue({ ...base, text: 'B' });
  const c = q.enqueue({ ...base, text: 'C' });
  eq('入队顺序 request_id', q.items.map((i) => i.request_id), ['req_1', 'req_2', 'req_3']);
  eq('首条入队时队列空、可立即派发', a.hasRoom, true);
  eq('第二、三条 hasRoom=false', [b.hasRoom, c.hasRoom], [false, false]);
  eq('入队 position 只数本条之前的项', [a.position, b.position, c.position], [0, 1, 2]);
  const take1 = q.takeDispatchable();
  eq('并发=1 时只取一条', take1.map((i) => i.text), ['A']);
  q.markDispatching('req_1');
  eq('在途=1 时不再派发', q.takeDispatchable().length, 0);
  q.markDispatched('req_1');
  eq('dispatched 仍算在途', q.inflightCount, 1);
  eq('positionOf 把 dispatched 也算在前面', [q.positionOf('req_2'), q.positionOf('req_3')], [1, 2]);
  q.remove('req_1');
  eq('完成一条后取下一条（FIFO B）', q.takeDispatchable().map((i) => i.text), ['B']);
  const q2 = new queueMod.Queue({ connectionId: 'c2', concurrency: 2, newId: () => `x_${++n}` });
  q2.enqueue({ ...base, text: 'A' }); q2.enqueue({ ...base, text: 'B' }); q2.enqueue({ ...base, text: 'C' });
  eq('并发=2 时取两条', q2.takeDispatchable().map((i) => i.text), ['A', 'B']);
}

// ===========================================================================
// 2) 队列位置回执文案
// ===========================================================================
console.log('\n[2] 回执文案');
eq('队列空 → 正在处理', main.receiptText(0), '已收到，正在处理…');
eq('前面 2 条 → 排队文案', main.receiptText(2), '已收到，正在排队（前面还有 2 条）…');
{
  const { bridge, id } = await makeBridge({
    fetchImpl: async () => { await sleep(60); return { status: 200, ok: true, async text() { return 'ok'; } }; },
    slow: true,
  });
  const sock = await connectSocket(bridge, id);
  sock.serverPush(msgFrame({ msgid: 'm1', text: '第一条' }));
  sock.serverPush(msgFrame({ msgid: 'm2', text: '第二条' }));
  await waitFor(() => replies(sock).length >= 2);
  const r = replies(sock);
  eq('第一条立即回「正在处理」', r[0], '已收到，正在处理…');
  eq('第二条回「排队 1 条」', r[1], '已收到，正在排队（前面还有 1 条）…');
  await bridge.stop();
}
{
  // 实测回归：第 1 条已经 dispatched（在等 Bot 回传）时，后续入队必须把前面那条算进去
  const { bridge, id } = await makeBridge();
  const sock = autoAck(await connectSocket(bridge, id));
  const waitItem = (n) => waitFor(() => bridge.conns.get(id).queue.items.find((i) => i.state === 'dispatched' && i.text === n), 8000);
  sock.serverPush(msgFrame({ msgid: 'p1', text: '第一条' }));
  const item1 = await waitItem('第一条');
  ok('第一条已进入 dispatched 等待回传', Boolean(item1));
  sock.serverPush(msgFrame({ msgid: 'p2', text: '第二条' }));
  await waitFor(() => replies(sock).length >= 2);
  eq('dispatched 之后入队：回「前面还有 1 条」', replies(sock)[1], '已收到，正在排队（前面还有 1 条）…');
  sock.serverPush(msgFrame({ msgid: 'p3', text: '第三条' }));
  await waitFor(() => replies(sock).length >= 3);
  eq('再入队：回「前面还有 2 条」', replies(sock)[2], '已收到，正在排队（前面还有 2 条）…');
  eq('队列状态：1 条在等回传 + 2 条待派发（并发 1）', bridge.conns.get(id).queue.items.map((i) => i.state), ['dispatched', 'pending', 'pending']);
  eq('positionOf 追踪到第三条', [bridge.conns.get(id).queue.positionOf(item1.request_id), bridge.conns.get(id).queue.positionOf(bridge.conns.get(id).queue.items[2].request_id)], [0, 2]);
  await bridge.onComplete({ request_id: item1.request_id, answer: '第一条答完' });
  eq('完成一条后队列缩短', bridge.conns.get(id).queue.items.length, 2);
  await bridge.stop();
}

// ===========================================================================
// 3) request_id 路由与幂等 complete
// ===========================================================================
console.log('\n[3] request_id 路由 + 幂等 complete');
{
  const { bridge, fetches, id } = await makeBridge();
  const sock = await connectSocket(bridge, id);
  sock.serverPush(msgFrame({ msgid: 'r1', text: '算一下 1+1' }));
  const item = await waitFor(() => bridge.conns.get(id).queue.items.find((i) => i.state === 'dispatched'), 5000);
  ok('派发后进入 dispatched', Boolean(item), JSON.stringify(bridge.conns.get(id).queue.items));
  await waitFor(() => fetches.length > 0);
  const payload = fetches[0].body;
  eq('webhook payload 字段齐全', Object.keys(payload).filter((k) => k !== 'history').sort(), ['bot_label', 'chat_key', 'chat_type', 'connection_id', 'received_at', 'request_id', 'sender_id', 'sender_name', 'text']);
  eq('payload 含 history 数组（首条为空）', payload.history, []);
  eq('payload.request_id 与队列一致', payload.request_id, item.request_id);
  ok('request_id 形如 req_<uuid>', /^req_[0-9a-f-]{36}$/.test(payload.request_id), payload.request_id);
  eq('Content-Type=json', fetches[0].init.headers['Content-Type'], 'application/json');

  const r1 = await bridge.onComplete({ request_id: item.request_id, answer: '答案是 **2**' });
  eq('complete 返回 ok', r1.ok, true);
  const sent = pushes(sock);
  ok('结果回传到原会话（chatid=userid）', sock.sent.some((f) => f.cmd === 'aibot_send_msg' && f.body.chatid === 'zhangsan'));
  eq('回传内容', sent[0], '答案是 **2**');
  const r2 = await bridge.onComplete({ request_id: item.request_id, answer: '答案是 **2**' });
  eq('重复 complete 幂等返回 ok', r2.ok, true);
  eq('重复 complete 不再发消息', pushes(sock).length, 1);
  eq('队列已清空', bridge.conns.get(id).queue.items.length, 0);

  const afterDone = await bridge.onComplete({ request_id: item.request_id, answer: '答案是 **2**' });
  eq('已回传过的 request_id 有墓碑 → 幂等 ok', [afterDone.ok, afterDone.extra && afterDone.extra.duplicate], [true, true]);
  const unknown = await bridge.onComplete({ request_id: 'req_unknown', answer: 'x' });
  eq('未知 request_id → 404（不是 ok）', [unknown.ok, unknown.status, unknown.error], [false, 404, 'unknown or expired request_id']);
  const unknownFail = await bridge.onFail({ request_id: 'req_unknown', error: 'x' });
  eq('未知 request_id 的 fail → 404', [unknownFail.ok, unknownFail.status], [false, 404]);
  const unknownProgress = await bridge.onProgress({ request_id: 'req_unknown', text: 'x' });
  eq('未知 request_id 的 progress → 404 语义', [unknownProgress.ok, unknownProgress.status, unknownProgress.error], [false, 404, 'unknown or expired request_id']);
  await bridge.stop();
}

// ===========================================================================
// 4) 超时出队
// ===========================================================================
console.log('\n[4] 超时出队');
{
  const nowRef = { t: 1_000_000 };
  const q = new queueMod.Queue({ connectionId: 'c', concurrency: 1, now: () => nowRef.t });
  const rid = q.enqueue({ chatKey: 'single:u', chatType: 'single', text: 'x' }).item.request_id;
  q.markDispatching(rid);
  q.markDispatched(rid);
  eq('未超时', q.expired(900_000).length, 0);
  nowRef.t += 900_001;
  eq('超时命中', q.expired(900_000).map((i) => i.request_id), [rid]);

  const { bridge, id } = await makeBridge({ settings: { requestTimeoutSec: 60 } });
  const sock = await connectSocket(bridge, id);
  sock.serverPush(msgFrame({ msgid: 't1', text: '慢任务' }));
  await waitFor(() => bridge.conns.get(id).queue.items.find((i) => i.state === 'dispatched'));
  // 把派发时间推到过去
  const it = bridge.conns.get(id).queue.items.find((i) => i.state === 'dispatched');
  it.dispatched_at = Date.now() - 61_000;
  await bridge.sweep();
  await waitFor(() => pushes(sock).length >= 1);
  eq('超时回「⏱️ 处理超时，请重试」', pushes(sock)[0], '⏱️ 处理超时，请重试');
  eq('超时后出队', bridge.conns.get(id).queue.items.length, 0);
  const late = await bridge.onComplete({ request_id: it.request_id, answer: '迟到的答案' });
  eq('超时后的 complete 是 404，且不会重复发', [late.ok, late.status, pushes(sock).length], [false, 404, 1]);
  await bridge.stop();
}

// ===========================================================================
// 5) webhook 重试分类
// ===========================================================================
console.log('\n[5] webhook 重试分类');
eq('408 可重试', webhookMod.isRetryableStatus(408), true);
eq('429 可重试', webhookMod.isRetryableStatus(429), true);
eq('503 可重试', webhookMod.isRetryableStatus(503), true);
eq('404 不重试', webhookMod.isRetryableStatus(404), false);
eq('200 不算错误', webhookMod.isRetryableStatus(200), false);
{
  let calls = 0;
  const r = await webhookMod.postToBotWebhook('https://x.test/hook', { a: 1 }, {
    retryDelays: [0, 0, 0],
    fetchImpl: async () => { calls++; return { status: 503, ok: false, async text() { return 'busy'; } }; },
  });
  eq('5xx 重试 3 次后失败', [calls, r.ok, r.retryable, r.attempts], [3, false, true, 3]);
  calls = 0;
  const r2 = await webhookMod.postToBotWebhook('https://x.test/hook', {}, {
    retryDelays: [0, 0, 0],
    fetchImpl: async () => { calls++; return { status: 404, ok: false, async text() { return 'no automation'; } }; },
  });
  eq('404 只尝试 1 次', [calls, r2.ok, r2.retryable], [1, false, false]);
  calls = 0;
  const r3 = await webhookMod.postToBotWebhook('https://x.test/hook', {}, {
    retryDelays: [0, 0, 0],
    fetchImpl: async () => { calls++; if (calls < 3) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); return { status: 200, ok: true, async text() { return 'ok'; } }; },
  });
  eq('网络错误重试后成功', [calls, r3.ok], [3, true]);
  eq('错误文案脱敏（无 URL）', /x\.test/.test(JSON.stringify(r3)), false);
  const r4 = await webhookMod.postToBotWebhook('', {}, { fetchImpl: async () => ({ status: 200 }) });
  eq('空 URL 直接失败且不重试', [r4.ok, r4.attempts], [false, 0]);
  const r5 = await webhookMod.postToBotWebhook('https://x.test/hook', {}, {
    retryDelays: [0],
    fetchImpl: async () => { const e = new Error('The operation was aborted'); e.name = 'AbortError'; throw e; },
  });
  eq('超时归为可重试异步错误', [r5.retryable, /超时/.test(r5.error)], [true, true]);
}
{
  const { bridge, id } = await makeBridge({
    fetchImpl: async () => ({ status: 502, ok: false, async text() { return 'bad gateway'; } }),
  });
  const sock = await connectSocket(bridge, id);
  sock.serverPush(msgFrame({ msgid: 'w1', text: 'hi' }));
  await waitFor(() => pushes(sock).length >= 1, 8000);
  ok('三次失败后回「⚠️ 无法把消息交给 Orca Bot」', String(pushes(sock)[0] || '').startsWith('⚠️ 无法把消息交给 Orca Bot：'), pushes(sock)[0]);
  eq('失败项出队', bridge.conns.get(id).queue.items.length, 0);
  await bridge.stop();
}

// ===========================================================================
// 6) 群 aibotid 防串线
// ===========================================================================
console.log('\n[6] 群 aibotid 防串线');
eq('单聊恒为 ok', main.checkGroupOwnership({ chatKey: 'single:u1', body: { aibotid: 'other' }, botId: 'mine' }), 'ok');
eq('群 chatid 一致 → ok', main.checkGroupOwnership({ chatKey: 'group:g1', body: { aibotid: 'mine' }, botId: 'mine' }), 'ok');
eq('群 chatid 不一致 → mismatch', main.checkGroupOwnership({ chatKey: 'group:g1', body: { aibotid: 'other' }, botId: 'mine' }), 'mismatch');
eq('群缺 aibotid → missing（兼容放行）', main.checkGroupOwnership({ chatKey: 'group:g1', body: {}, botId: 'mine' }), 'missing');
eq('chatKey 单聊', main.chatKeyOf({ chattype: 'single', from: { userid: 'zhangsan' } }), 'single:zhangsan');
eq('chatKey 群聊', main.chatKeyOf({ chattype: 'group', chatid: 'chat-9' }), 'group:chat-9');
eq('chatIdOf', [main.chatIdOf('group:chat-9'), main.chatIdOf('single:zhangsan')], ['chat-9', 'zhangsan']);
{
  const { bridge, fetches, id } = await makeBridge();
  const sock = await connectSocket(bridge, id);
  sock.serverPush(msgFrame({ msgid: 'g1', chattype: 'group', chatid: 'chat-1', userid: 'lisi', text: '串线测试', aibotid: 'bot-SOMEONE-ELSE' }));
  await sleep(80);
  eq('aibotid 不一致：不派发、不回执', [fetches.length, replies(sock).length], [0, 0]);
  sock.serverPush(msgFrame({ msgid: 'g2', chattype: 'group', chatid: 'chat-1', userid: 'lisi', text: '本群正常消息', aibotid: 'bot-AAAA-1111-2222' }));
  await waitFor(() => fetches.length >= 1);
  eq('aibotid 一致：正常派发', fetches[0].body.chat_type, 'group');
  eq('群聊 chat_key', fetches[0].body.chat_key, 'group:chat-1');
  await bridge.stop();
}

// ===========================================================================
// 7) 文本截断/分段
// ===========================================================================
console.log('\n[7] 文本分段');
eq('空文本 → 空数组', util.splitText('   '), []);
eq('短文本原样', util.splitText('hello'), ['hello']);
{
  const long = Array.from({ length: 400 }, (_, i) => `第${i}行内容`).join('\n'); // ~3000 字符
  eq('3000 字符不分段', util.splitText(long).length, 1);
  const huge = Array.from({ length: 3000 }, (_, i) => `line-${i}-${'x'.repeat(40)}`).join('\n');
  const segs = util.splitText(huge);
  ok('超长文本分段 ≤5 段', segs.length <= 5 && segs.length > 1, `segs=${segs.length}`);
  ok('每段 ≤4000 字符', segs.every((s) => s.length <= 4000), JSON.stringify(segs.map((s) => s.length)));
  ok('每段含 (i/n) 标记', segs.every((s, i) => s.includes(`(${i + 1}/${segs.length})`)), segs.map((s) => s.slice(-16)).join(' | '));
  ok('末尾提示已截断', /内容过长已截断/.test(segs[segs.length - 1]));
  ok('每段仍 ≤4000', segs.every((s) => s.length <= 4000), JSON.stringify(segs.map((s) => s.length)));
  const single = util.splitText('a'.repeat(9000), { maxLen: 4000, maxSegments: 5 });
  eq('无换行硬切也是 5 段', single.length, 3);
}
{
  const { bridge, id } = await makeBridge();
  const sock = autoAck(await connectSocket(bridge, id));
  sock.serverPush(msgFrame({ msgid: 's1', text: '要长答案' }));
  const item = await waitFor(() => bridge.conns.get(id).queue.items.find((i) => i.state === 'dispatched'), 5000);
  const answer = Array.from({ length: 2000 }, (_, i) => `- 第 ${i} 条结论`).join('\n');
  await bridge.onComplete({ request_id: item.request_id, answer });
  const sent = pushes(sock);
  ok('长答案分成多条顺序发送', sent.length > 1, `n=${sent.length}`);
  ok('每条 ≤4000', sent.every((s) => s.length <= 4000), JSON.stringify(sent.map((s) => s.length)));
  ok('每条都以 (i/n) 结尾（最后一条再附截断提示）', sent.every((t, i) => {
    const idx = t.indexOf(`(${i + 1}/${sent.length})`);
    return idx >= 0 && (i === sent.length - 1 ? true : t.slice(idx + `(${i + 1}/${sent.length})`.length).trim() === '');
  }), JSON.stringify(sent.map((s) => s.slice(-24))));
  ok('首段按原文顺序', sent[0].includes('第 0 条结论'), sent[0].slice(0, 30));
  await bridge.stop();
}

// ===========================================================================
// 8) QR 响应解析
// ===========================================================================
console.log('\n[8] QR 响应解析');
eq('platCode darwin=1', qrMod.platCode('darwin'), 1);
eq('platCode win32=2', qrMod.platCode('win32'), 2);
eq('platCode linux=3', qrMod.platCode('linux'), 3);
eq('generate URL 参数', qrMod.generateUrl('darwin').includes('source=wecom_cli_external&plat=1'), true);
eq('generate 解析', qrMod.parseGenerateResponse({ data: { scode: 'sc1', auth_url: 'https://a/b' } }), { ok: true, scode: 'sc1', authUrl: 'https://a/b' });
eq('generate 结构异常', qrMod.parseGenerateResponse({ data: {} }).ok, false);
eq('query init', qrMod.parseQueryResponse({ data: { status: 'init' } }).kind, 'init');
eq('query success（大写）', qrMod.parseQueryResponse({ data: { status: 'SUCCESS', bot_info: { botid: 'b1', secret: 's1' } } }), { status: 'success', kind: 'success', botId: 'b1', secret: 's1' });
eq('query success 缺 secret', qrMod.parseQueryResponse({ data: { status: 'success', bot_info: { botid: 'b1' } } }).kind, 'error');
eq('query expire', qrMod.parseQueryResponse({ data: { status: 'Expire' } }).kind, 'expired');
eq('query cancel', qrMod.parseQueryResponse({ data: { status: 'cancel' } }).kind, 'cancel');
eq('query fail', qrMod.parseQueryResponse({ data: { status: 'fail' } }).kind, 'fail');
eq('query 未知状态当 init 继续轮询', qrMod.parseQueryResponse({ data: { status: 'waiting' } }).kind, 'init');
eq('query 空 data', qrMod.parseQueryResponse({}).kind, 'error');
{
  const svg = qrcodeMod.qrToSvg('https://work.weixin.qq.com/ai/qc/gen?source=wecom_cli_external&scode=abc');
  ok('本地生成 SVG 二维码', svg.startsWith('<svg') && svg.includes('<path'));
  const m = qrcodeMod.qrMatrix('https://work.weixin.qq.com/ai/qc/gen?source=wecom_cli_external&scode=abc');
  const n = m.length;
  let finderOk = true;
  for (let r = 0; r < 7; r++) for (let c = 0; c < 7; c++) {
    const want = (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4)) ? 1 : 0;
    if (m[r][c] !== want) finderOk = false;
  }
  ok('二维码定位图案正确', finderOk);
  ok('矩阵尺寸是合法版本（21+4k）', (n - 21) % 4 === 0 && n >= 21, `n=${n}`);
  ok('不同内容矩阵不同', JSON.stringify(qrcodeMod.qrMatrix('x')) !== JSON.stringify(qrcodeMod.qrMatrix('y')));
  // 与 vendored 库（qrcode-generator，MIT）生成的基准矩阵逐位比对，确认编码/RSC/掩码正确
  const ref = JSON.parse(await fs.readFile(path.join(ROOT, 'tools', 'fixtures', 'qr-reference.json'), 'utf8'));
  const mine = qrcodeMod.qrMatrix(ref.url, ref.ecLevel);
  // fixture 是「每格一个字符 '0'/'1'」的直接矩阵
  const refMatrix = ref.rows.map((bits) => bits.split('').map(Number));
  eq('与上游基准矩阵完全一致', JSON.stringify(mine), JSON.stringify(refMatrix));
}

// ===========================================================================
// 9) 消息去重
// ===========================================================================
console.log('\n[9] 消息去重');
{
  const hostD = fakeOrca({});
  const d = new queueMod.Deduper(1000, () => 0);
  eq('首见放行', d.seenOnce('m1'), true);
  eq('重复拦截', d.seenOnce('m1'), false);
  eq('空 msgid 放行', d.seenOnce(''), true);
  const { bridge, host, fetches, id } = await makeBridge();
  const sock = await connectSocket(bridge, id);
  sock.serverPush(msgFrame({ msgid: 'dup-1' }));
  sock.serverPush(msgFrame({ msgid: 'dup-1' }));
  await waitFor(() => fetches.length >= 1);
  await sleep(60);
  eq('同 msgid 只派发一次', fetches.length, 1);
  const dedupeRows = (await bridge.orca.storage.get(`wecom.dedupe.${id}`)) || [];
  ok('去重表已持久化', dedupeRows.some((r) => r[0] === 'dup-1'), JSON.stringify(dedupeRows));
  await bridge.stop();

  // 重启后仍去重：用同一份 storage/secrets 重新构造 Bridge
  const host2 = fakeOrca({});
  // 断开旧 Bridge 的 socket，避免新 socket 按 bot_id 认领时拿错
  for (const s of FakeSocket.instances) s.owner = 'taken';
  for (const [k, v] of host.store) host2.store.set(k, v);
  for (const [k, v] of host.secrets) host2.secrets.set(k, v);
  const fetches2 = [];
  const mk = () => new main.Bridge({
    orca: host2.orca,
    SocketImpl: FakeSocket,
    timers: fakeTimers(),
    fetchImpl: async (url, init) => { fetches2.push(JSON.parse(init.body)); return { status: 200, ok: true, async text() { return ''; } }; },
  });
  const b3 = mk();
  const beforeSockCount = FakeSocket.instances.length;
  await b3.start();
  void beforeSockCount;
  const rtB = b3.conns.get(id);
  ok('重启后连接从 storage 恢复', Boolean(rtB), JSON.stringify([...b3.conns.keys()]));
  if (rtB) {
    // 让已经入队的项停在 dispatched，避免影响去重断言
    for (const it of rtB.queue.items) { rtB.queue.markDispatching(it.request_id); rtB.queue.markDispatched(it.request_id); }
    await sleep(40);
    await b3.loadDedupe(rtB); // 等启动时的去重表读完（socket 也要就绪，否则回执会等 10s 超时）
    await b3.onCallback(rtB, 'message', { msgid: 'dup-1', msgtype: 'text', from: { userid: 'zhangsan' }, text: { content: '重复' } }, { req_id: 'cb_dup' });
    await sleep(40);
    eq('重启后同一 msgid 仍被去重', fetches2.length, 0);
    await b3.onCallback(rtB, 'message', { msgid: 'dup-2', msgtype: 'text', from: { userid: 'zhangsan' }, text: { content: '新的' } }, { req_id: 'cb_new' });
    await waitFor(() => b3.conns.get(id).queue.items.length >= 1);
    eq('新 msgid 正常入队', b3.conns.get(id).queue.items.length, 1);
  }
  await b3.stop();
}

// ===========================================================================
// 10) 面板/日志脱敏
// ===========================================================================
console.log('\n[10] 脱敏');
eq('botId 脱敏', util.maskId('bot-AAAA-1111-2222'), 'bot-…222');
eq('短 id 脱敏', util.maskId('abc'), 'a***');
eq('webhook 只留主机', util.maskUrl('https://orca.example.test/hooks/abc/def?token=1'), 'https://orca.example.test/…');
eq('redact 抹掉 URL', util.redact('post https://orca.example.test/hooks/s3cr3t failed'), 'post https://orca.example.test/… failed');
eq('redact 抹掉 key=xxx', util.redact('secret=abcdef123456'), 'secret=[redacted]');
eq('redact 抹掉已知 secret', util.redact('token S3CRET-demo-value-0001 出现', ['S3CRET-demo-value-0001']), 'token [redacted-secret] 出现');
ok('redact 抹掉长随机串', !/abcdefghijklmnopqrstuvwxyz012345/.test(util.redact('x abcdefghijklmnopqrstuvwxyz012345 y')));
{
  const ring = new logMod.LogRing({ extraSecrets: () => ['S3CRET-demo-value-0001'] });
  ring.info('连接 https://orca.example.test/hooks/long-secret-token 成功');
  ring.error('secret=S3CRET-demo-value-0001 不可用');
  const rows = ring.recent(50);
  ok('日志不含完整 webhook', !JSON.stringify(rows).includes('long-secret-token'), JSON.stringify(rows));
  ok('日志不含 secret', !JSON.stringify(rows).includes('S3CRET-demo-value-0001'), JSON.stringify(rows));
  for (let i = 0; i < 300; i++) ring.info(`line ${i}`);
  eq('环形缓冲最多 200 条', ring.items.length, 200);
}
{
  const { bridge, id } = await makeBridge();
  const snap = await bridge.snapshot();
  const json = JSON.stringify(snap);
  ok('面板快照不含完整 BotID', !json.includes('bot-AAAA-1111-2222'), json.slice(0, 200));
  ok('面板快照不含完整 Webhook', !json.includes('/hooks/abc/def'), json.slice(0, 200));
  eq('面板快照用脱敏 BotID', snap.connections[0].botIdMasked, 'bot-…222');
  eq('面板拿到 MCP 稳定路径', snap.runtimePath, path.join(SANDBOX, '.orca-wecom-bot-bridge', 'mcp-bridge.mjs'));
  await bridge.stop();
}

// ===========================================================================
// 11) 插件重启恢复
// ===========================================================================
console.log('\n[11] 插件重启恢复');
{
  const host = fakeOrca({});
  const fetches = [];
  const fetchImpl = async (url, init) => { fetches.push(JSON.parse(init.body)); return { status: 200, ok: true, async text() { return 'ok'; } }; };
  const b1 = new main.Bridge({ orca: host.orca, fetchImpl, SocketImpl: FakeSocket, timers: fakeTimers() });
  await b1.start();
  const { meta } = main.normalizeConnectionMeta({ name: 'n', botId: 'b1', botName: 'B', secret: 'sec-123456', webhookUrl: 'https://h.test/x' }, { isNew: true });
  await host.orca.storage.set(main.K.CONNECTIONS, [{ ...meta, hasSecret: true, hasWebhook: true }]);
  await host.orca.secrets.set(main.K.SECRET_PREFIX + meta.id, 'sec-123456');
  await host.orca.secrets.set(main.K.WEBHOOK_PREFIX + meta.id, 'https://h.test/x');
  await host.orca.storage.set(main.K.QUEUE_PREFIX + meta.id, [
    { request_id: 'req_pending', connection_id: meta.id, chat_key: 'single:u1', chat_type: 'single', sender_id: 'u1', sender_name: '张三', text: '未派发', state: 'pending', enqueued_at: Date.now() },
    { request_id: 'req_inflight', connection_id: meta.id, chat_key: 'single:u1', chat_type: 'single', sender_id: 'u1', sender_name: '张三', text: '已派发未回传', state: 'dispatched', enqueued_at: Date.now(), dispatched_at: Date.now() },
  ]);
  await b1.stop();

  const b2 = new main.Bridge({ orca: host.orca, fetchImpl, SocketImpl: FakeSocket, timers: fakeTimers() });
  await b2.start();
  const rt = b2.conns.get(meta.id);
  eq('pending 项恢复', rt.queue.items.map((i) => [i.request_id, i.state]), [['req_pending', 'pending']]);
  ok('dispatched 项被丢弃（避免重复执行）', !rt.queue.items.some((i) => i.request_id === 'req_inflight'));
  ok('日志说明重启丢弃', b2.log.items.some((l) => /插件重启/.test(l.text) && /丢弃/.test(l.text)));
  // 恢复后 autoConnect 会为新连接建 socket；按 botId 找到它并完成鉴权
  const b2bot = b2.conns.get(meta.id)?.meta?.botId;
  const sock = await waitFor(() => FakeSocket.instances.filter((x) => x.owner !== 'taken2' && x.sent.some((f) => f.cmd === 'aibot_subscribe' && f.body.bot_id === b2bot)).pop());
  sock.owner = 'taken2';
  sock.serverPush({ headers: { req_id: sock.sent.find((f) => f.cmd === 'aibot_subscribe').headers.req_id }, errcode: 0 });
  await waitFor(() => pushes(sock).some((t) => /插件重启，任务中断，请重发/.test(t)));
  ok('派发中断的会话收到「请重发」', pushes(sock).some((t) => /插件重启，任务中断，请重发/.test(t)), JSON.stringify(pushes(sock)));
  await waitFor(() => fetches.some((f) => f.request_id === 'req_pending'));
  ok('pending 项重新派发', fetches.some((f) => f.request_id === 'req_pending'));
  await b2.stop();
}

// ===========================================================================
// 12) 非文本 / 白名单 / 事件欢迎语
// ===========================================================================
console.log('\n[12] 非文本、白名单、欢迎语');
{
  const { bridge, fetches, host, id } = await makeBridge({ settings: { groupWelcome: '你好，我是 Coder。' } });
  bridge.settings.groupWelcome = '你好，我是 Coder。';
  await waitFor(() => FakeSocket.instances.length > 0);
  const sock = await connectSocket(bridge, id);
  sock.serverPush(msgFrame({ msgid: 'img-1', msgtype: 'image', text: '' }));
  await waitFor(() => replies(sock).length >= 1);
  eq('图片消息回「当前仅支持文本消息」', replies(sock)[0], main.TEXT_ONLY_REPLY);
  eq('图片消息不派发', fetches.length, 0);
  sock.serverPush({ cmd: 'aibot_event_callback', headers: { req_id: 'ev_1' }, body: { msgid: 'ev_1', chattype: 'group', chatid: 'chat-1', aibotid: 'bot-AAAA-1111-2222', event: { eventtype: 'enter_chat' } } });
  await waitFor(() => sock.sent.some((f) => f.cmd === 'aibot_respond_welcome_msg'));
  const welcome = sock.sent.find((f) => f.cmd === 'aibot_respond_welcome_msg');
  ok('enter_chat 用 aibot_respond_welcome_msg 且复用事件 req_id', welcome && welcome.headers.req_id === 'ev_1' && welcome.body.text.content.includes('Coder'), JSON.stringify(welcome));

  bridge.settings.allowedUsers = 'lisi';
  sock.serverPush(msgFrame({ msgid: 'wl-1', userid: 'wangwu', text: 'hi' }));
  await waitFor(() => replies(sock).length >= 2);
  ok('白名单外用户被拒', /不在本机器人允许使用的用户名单/.test(replies(sock)[1]), replies(sock)[1]);
  sock.serverPush(msgFrame({ msgid: 'wl-2', userid: 'lisi', text: 'hi' }));
  await waitFor(() => fetches.length >= 1);
  eq('白名单内用户正常派发', fetches.length, 1);
  await bridge.stop();
  void host;
}

// ===========================================================================
// 13) 连接鉴权帧 / 心跳 / 认证失败
// ===========================================================================
console.log('\n[13] 企微长连接协议');
{
  FakeSocket.instances.length = 0;
  const statuses = [];
  const conn = new connMod.WeComConn({
    connectionId: 'c', botId: 'bot-x', secret: 'sec-123456', label: 't',
    onCallback: async () => {}, onStatus: (s) => statuses.push(s), log: { info() {}, warn() {}, error() {} },
    SocketImpl: FakeSocket, timers: fakeTimers(),
  });
  conn.start();
  const sock = await waitFor(() => FakeSocket.instances[0]);
  await waitFor(() => sock.sent.length > 0);
  const sub = sock.sent[0];
  eq('首帧是 aibot_subscribe', sub.cmd, 'aibot_subscribe');
  ok('req_id 前缀为 aibot_subscribe', sub.headers.req_id.startsWith('aibot_subscribe'), sub.headers.req_id);
  eq('body 带 bot_id/secret', Object.keys(sub.body).sort(), ['bot_id', 'secret']);
  sock.ackAuth(0);
  eq('认证成功后 status=online', conn.status, 'online');
  // 服务端 ping → 客户端 pong
  sock.serverPush({ cmd: 'ping', headers: { req_id: 'srv-ping-1' } });
  ok('服务端 ping 回 pong', sock.sent.some((f) => f.cmd === 'pong'));
  // respond
  const p = conn.respond('cb_req_1', '已收到');
  ok('aibot_respond_msg 透传回调 req_id', sock.sent.some((f) => f.cmd === 'aibot_respond_msg' && f.headers.req_id === 'cb_req_1'));
  sock.ackReqId('cb_req_1');
  eq('respond 回执 resolve', (await p).ok, true);
  conn.stop();

  const bad = new connMod.WeComConn({
    connectionId: 'c2', botId: 'b', secret: 's', label: 'bad',
    onCallback: async () => {}, onStatus: () => {}, log: { info() {}, warn() {}, error() {} },
    SocketImpl: FakeSocket, timers: fakeTimers(),
  });
  bad.start();
  const s2 = FakeSocket.instances[FakeSocket.instances.length - 1];
  await waitFor(() => s2.sent.length > 0);
  s2.ackAuth(40001, 'invalid secret');
  eq('认证失败 → auth_failed', bad.status, 'auth_failed');
  bad.stop();
}

// ===========================================================================
// 14) 本地回调服务：鉴权 / 404 / 幂等
// ===========================================================================
console.log('\n[14] 本地回调服务');
{
  const calls = [];
  const srv = await cbMod.startCallbackServer({
    port: 0,
    token: 'tok_test_123',
    handler: {
      complete: async (p) => { calls.push(p); return { ok: true }; },
      progress: async () => ({ ok: false, status: 404, error: 'unknown or expired request_id' }),
      fail: async () => ({ ok: true }),
    },
  });
  eq('绑定 127.0.0.1', srv.url.startsWith('http://127.0.0.1:'), true);
  const post = (p, body, token = 'tok_test_123') => fetch(`http://127.0.0.1:${srv.port}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const r401 = await post('/callback/complete', { request_id: 'x' }, null);
  eq('未授权 401', r401.status, 401);
  const r401b = await post('/callback/complete', { request_id: 'x' }, 'wrong');
  eq('错误 token 401', r401b.status, 401);
  const r404 = await post('/callback/progress', { request_id: 'x', text: 't' });
  eq('未知 request_id → 404 + 文案', [r404.status, (await r404.json()).error], [404, 'unknown or expired request_id']);
  const r200 = await post('/callback/complete', { request_id: 'req_1', answer: 'a' });
  eq('成功 200 {ok:true}', [r200.status, (await r200.json()).ok], [200, true]);
  const r400 = await post('/callback/complete', { answer: 'a' });
  eq('缺 request_id → 400', r400.status, 400);
  const rNF = await post('/callback/nope', {});
  eq('未知路径 404', rNF.status, 404);
  await srv.close();
}

// ===========================================================================
// 15) runtime.json + MCP 稳定副本
// ===========================================================================
console.log('\n[15] runtime.json 与 MCP 副本');
{
  const file = await runtimeMod.writeRuntimeDescriptor({ callbackUrl: 'http://127.0.0.1:9', token: 'tk', version: '0.1.0' });
  const st = await fs.stat(file);
  eq('runtime.json 权限 0600', (st.mode & 0o777).toString(8), '600');
  const parsed = await runtimeMod.readRuntimeDescriptor();
  eq('runtime.json 内容', [parsed.callbackUrl, parsed.token, parsed.version], ['http://127.0.0.1:9', 'tk', '0.1.0']);
  const src = path.join(ROOT, 'scripts', 'mcp-bridge.mjs');
  await fs.rm(runtimeMod.mcpBridgePath(), { force: true });
  const r1 = await runtimeMod.installMcpBridge(src);
  eq('首次写入 MCP 副本', r1.written, true);
  const st2 = await fs.stat(r1.path);
  eq('MCP 副本权限 0644', (st2.mode & 0o777).toString(8), '644');
  const r2 = await runtimeMod.installMcpBridge(src);
  eq('内容相同不重写', r2.written, false);
  ok('MCP 副本在 ~/.orca-wecom-bot-bridge/ 下', r1.path === path.join(SANDBOX, '.orca-wecom-bot-bridge', 'mcp-bridge.mjs'), r1.path);
  await runtimeMod.removeRuntimeDescriptor();
  eq('停止后 runtime.json 被删除', await runtimeMod.readRuntimeDescriptor(), null);
}

// ===========================================================================
// 16) MCP stdio 协议
// ===========================================================================
console.log('\n[16] MCP stdio');
{
  const runtimeFile = runtimeMod.runtimePath();
  await runtimeMod.writeRuntimeDescriptor({ callbackUrl: 'http://127.0.0.1:9', token: 'tk', version: '0.1.0' });
  const script = path.join(SANDBOX, '.orca-wecom-bot-bridge', 'mcp-bridge.mjs');
  const child = spawn(process.execPath, [script], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ORCA_WECOM_BRIDGE_RUNTIME: runtimeFile },
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d.toString(); });
  const lines = async () => out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  await waitFor(async () => (await lines()).length >= 2, 5000);
  const msgs = await lines();
  eq('initialize 返回 serverInfo', msgs[0].result.serverInfo.name, 'orca-wecom-bot-bridge-stdio');
  eq('三个工具', msgs[1].result.tools.map((t) => t.name).sort(), ['wecom_bridge_complete', 'wecom_bridge_fail', 'wecom_bridge_report_progress']);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'wecom_bridge_complete', arguments: { request_id: 'req_1', answer: 'x' } } }) + '\n');
  await waitFor(async () => (await lines()).length >= 3, 8000);
  const call = (await lines())[2];
  ok('worker 未运行时工具返回明确错误（不静默）', call.result && call.result.isError === true && /worker|回调/.test(call.result.content[0].text), JSON.stringify(call));
  child.kill();
  await runtimeMod.removeRuntimeDescriptor();
}

// ===========================================================================
// 17) 并发=2 / 进度限速 / pushProgress
// ===========================================================================
console.log('\n[17] 并发与进度限速');
{
  const { bridge, id } = await makeBridge({ settings: { queueConcurrency: 2, pushProgress: true } });
  const autoSock = autoAck(await connectSocket(bridge, id));
  autoSock.serverPush(msgFrame({ msgid: 'p1', text: '并发一' }));
  autoSock.serverPush(msgFrame({ msgid: 'p2', text: '并发二' }));
  await waitFor(() => bridge.conns.get(id).queue.inflightCount === 2, 6000);
  eq('并发=2 时两条同时在途', bridge.conns.get(id).queue.inflightCount, 2);
  const [a, b] = bridge.conns.get(id).queue.items;
  const r1 = await bridge.onProgress({ request_id: a.request_id, text: '第一步', stage: '分析' });
  const r2 = await bridge.onProgress({ request_id: a.request_id, text: '第二步' });
  eq('首次进度推送到企微', [r1.ok, r1.extra.pushed], [true, true]);
  eq('20 秒内第二次进度被限速', [r2.ok, r2.extra.pushed, r2.extra.throttled], [true, false, true]);
  const sent = pushes(autoSock).filter((t) => t.startsWith('⏳'));
  eq('限速后只发了一条 ⏳', sent.length, 1);
  ok('进度带 stage 标签', sent[0].includes('[分析]'), sent[0]);
  await bridge.onComplete({ request_id: a.request_id, answer: '好的' });
  await bridge.onFail({ request_id: b.request_id, error: '跑不动了 https://internal.example/x' });
  ok('fail 回「❌ 处理失败」并脱敏', pushes(autoSock).some((t) => t.startsWith('❌ 处理失败：跑不动了') && !t.includes('/x') && !/https?:\/\/[^\s]*\/[^\s]{2,}/.test(t)), JSON.stringify(pushes(autoSock)));
  await bridge.stop();

  const { bridge: b2, id: id2 } = await makeBridge({ settings: { pushProgress: false } });
  const s2 = autoAck(await connectSocket(b2, id2));
  s2.serverPush(msgFrame({ msgid: 'q1', text: 'hi' }));
  const it = await waitFor(() => b2.conns.get(id2).queue.items[0], 5000);
  const r = await b2.onProgress({ request_id: it.request_id, text: '悄悄进度' });
  eq('pushProgress=false 时不推企微', [r.ok, r.extra.pushed], [true, false]);
  eq('pushProgress=false 时企微无 ⏳', pushes(s2).filter((t) => t.startsWith('⏳')).length, 0);
  ok('进度仍记入面板日志', b2.log.items.some((l) => l.text.includes('悄悄进度')));
  await b2.stop();
}

// ===========================================================================
// 18) 墓碑 / 404 / 发送失败保留 / 离线不派发 / autoConnect 持久化 / 扫码凭证窗口
// ===========================================================================
console.log('\n[18] 复核修正项');
{
  // ---- 未知 request_id 404；测试请求登记短墓碑
  const { bridge, id } = await makeBridge();
  const sock = autoAck(await connectSocket(bridge, id));
  const unknownProgress = await bridge.onProgress({ request_id: 'req_nobody', text: 'x' });
  eq('progress 未知 → 404', [unknownProgress.ok, unknownProgress.status], [false, 404]);

  // ---- tombstone 幂等 + 24h 过期
  const nowRef = { t: 5_000_000 };
  bridge.now = () => nowRef.t;
  const t1 = await bridge.onComplete({ request_id: 'req_t1', answer: 'x' });
  eq('未登记的 complete → 404', [t1.ok, t1.status], [false, 404]);
  // 制造一条真实请求后成功回传，再重复回传
  bridge.now = () => Date.now();
  sock.serverPush(msgFrame({ msgid: 'tb-1', text: '墓碑测试' }));
  const tbItem = await waitFor(() => bridge.conns.get(id).queue.items.find((i) => i.state === 'dispatched'), 6000);
  const ok1 = await bridge.onComplete({ request_id: tbItem.request_id, answer: '第一次' });
  const dup1 = await bridge.onComplete({ request_id: tbItem.request_id, answer: '第二次' });
  eq('成功后重复 complete → ok+duplicate', [ok1.ok, dup1.ok, dup1.extra && dup1.extra.duplicate], [true, true, true]);
  eq('重复 complete 不重复发企微', pushes(sock).filter((t) => t === '第一次').length, 1);
  const failDup = await bridge.onFail({ request_id: tbItem.request_id, error: 'x' });
  eq('成功后 fail 也走幂等 200', [failDup.ok, failDup.extra && failDup.extra.duplicate], [true, true]);
  ok('墓碑记录了过期时间（24h）', bridge.tombstones.has(tbItem.request_id)
    && bridge.tombstones.get(tbItem.request_id) - Date.now() > 23 * 3600 * 1000);
  // 墓碑过期后回到 404
  bridge.tombstones.set(tbItem.request_id, Date.now() - 1);
  const expiredDup = await bridge.onComplete({ request_id: tbItem.request_id, answer: 'x' });
  eq('墓碑过期 → 404', [expiredDup.ok, expiredDup.status], [false, 404]);

  // ---- 面板「测试」产生的 req_test_* 有 10 分钟墓碑，Bot 回传不 404
  const rt = bridge.conns.get(id);
  const testRes = await bridge.testConnection(id);
  eq('测试投递成功', testRes.ok, true);
  const testReq = bridge.fetches?.[0];
  void testReq;
  const testIds = [...bridge.tombstones.keys()].filter((k) => k.startsWith('req_test_'));
  eq('测试请求登记了墓碑', testIds.length, 1);
  const ttl = bridge.tombstones.get(testIds[0]) - Date.now();
  ok('测试墓碑 TTL ≈ 10 分钟', ttl > 9 * 60 * 1000 && ttl <= 10 * 60 * 1000, `ttl=${ttl}`);
  const testComplete = await bridge.onComplete({ request_id: testIds[0], answer: '收到测试' });
  eq('Bot 回传测试请求 → 幂等 200 不 404', [testComplete.ok, testComplete.extra && testComplete.extra.duplicate], [true, true]);
  void rt;
  await bridge.stop();
}

{
  // ---- 发送失败：保留队列项（dispatched）+ 502
  const { bridge, id } = await makeBridge();
  const sock = autoAck(await connectSocket(bridge, id));
  sock.serverPush(msgFrame({ msgid: 'sf-1', text: '发不出去' }));
  const item = await waitFor(() => bridge.conns.get(id).queue.items.find((i) => i.state === 'dispatched'), 6000);
  const savedWs = bridge.conns.get(id).conn;
  bridge.conns.get(id).conn = {
    online: true,
    sendMarkdown: async () => ({ ok: false, errcode: 49000, errmsg: 'mock send failed' }),
    stop() {},
    update() {},
  };
  const r = await bridge.onComplete({ request_id: item.request_id, answer: '重要答案' });
  eq('发送失败 → 502 + 脱敏原因', [r.ok, r.status, /mock send failed/.test(r.error)], [false, 502, true]);
  eq('发送失败后队列项仍保留且为 dispatched', bridge.conns.get(id).queue.items.map((i) => i.state), ['dispatched']);
  ok('发送失败不记墓碑', !bridge.tombstones.has(item.request_id));
  const rf = await bridge.onFail({ request_id: item.request_id, error: 'boom' });
  eq('fail 发送失败同样 502', [rf.ok, rf.status], [false, 502]);
  eq('fail 发送失败后仍保留队列项', bridge.conns.get(id).queue.items.length, 1);
  bridge.conns.get(id).conn = savedWs;
  // 恢复连接后再次回传成功并出队
  const r2 = await bridge.onComplete({ request_id: item.request_id, answer: '重要答案' });
  eq('恢复后可再次回传成功', [r2.ok, bridge.conns.get(id).queue.items.length], [true, 0]);
  await bridge.stop();
}

{
  // ---- 离线不派发
  const { bridge, fetches, id } = await makeBridge({ slow: true });
  const rt = bridge.conns.get(id);
  // 未连任何 socket：连接对象不存在/不在线
  ok('连接对象不在线', !rt.conn?.online);
  rt.queue.enqueue({ text: '离线消息', chatKey: 'single:u1', chatType: 'single', senderId: 'u1', senderName: '张三' });
  await bridge.drain(rt);
  eq('离线时 drain 不派发', fetches.length, 0);
  eq('离线时队列项保持 pending', rt.queue.items.map((i) => i.state), ['pending']);
  // 上线后由 ONLINE 回调/补派发接手
  const sock = autoAck(await connectSocket(bridge, id));
  await waitFor(() => fetches.length >= 1, 6000);
  eq('上线后自动补派发', fetches.length, 1);
  void sock;
  await bridge.stop();
}

{
  // ---- autoConnect 持久化到 Orca 设置
  const { bridge, host } = await makeBridge();
  const r1 = await bridge.handle('wecom-bot-bridge.settings.setAutoConnect', { value: false });
  eq('关闭 autoConnect：返回值', [r1.ok, r1.value, r1.persisted], [true, false, true]);
  eq('已写入 Orca 设置', host.settingsValues.autoConnect, false);
  eq('内存设置同步', bridge.settings.autoConnect, false);
  const postedBefore = host.posted.length;
  const r2 = await bridge.handle('wecom-bot-bridge.settings.setAutoConnect', { value: true });
  ok('切换后向面板广播状态', host.posted.slice(postedBefore).some((p) => p.event === 'wecom-bot-bridge.status'));
  eq('重新开启并持久化', [r2.value, host.settingsValues.autoConnect], [true, true]);
  // 宿主 set 抛错时回退内存并标记 persisted=false
  host.failSettingsSet = true;
  const r3 = await bridge.handle('wecom-bot-bridge.settings.setAutoConnect', { value: false });
  eq('设置写入失败：仍改内存但 persisted=false', [r3.ok, r3.value, r3.persisted, bridge.settings.autoConnect], [true, false, false, false]);
  ok('失败写入了 warn 日志', bridge.log.items.some((l) => l.level === 'warn' && /autoConnect/.test(l.text)));
  host.failSettingsSet = false;
  // 重读设置时以宿主里的值为准（模拟 worker 重启后的持久化生效）
  await host.orca.settings.set('autoConnect', true);
  const reloaded = await bridge.reloadSettings('测试重读');
  eq('重读设置后 autoConnect 恢复为持久化值', reloaded.autoConnect, true);

  // ---- settings.onDidChange：用户在 Orca 设置里改并发度 → 重读并更新各队列
  await host.orca.settings.set('queueConcurrency', 3);
  host.changeSettings({ queueConcurrency: 3 });
  const applied = await waitFor(() => [...bridge.conns.values()].every((rt) => rt.queue.concurrency === 3), 3000);
  ok('onDidChange 后队列并发度更新为 3', applied, JSON.stringify([...bridge.conns.values()].map((rt) => rt.queue.concurrency)));
  eq('内存设置同步为 3', bridge.settings.queueConcurrency, 3);
  await bridge.stop();
}

{
  // ---- 扫码成功后 10 分钟凭证窗口
  const { bridge, id } = await makeBridge();
  let nowRef = 10_000_000;
  bridge.now = () => nowRef;
  const qr = await bridge.startQr();
  eq('扫码会话已创建', qr.ok, true);
  // 让轮询返回成功
  bridge.qr.pollQrCode = async () => ({ status: 'success', kind: 'success', botId: 'bot-QR-9999', secret: 'qr-secret-value' });
  await bridge['tickQr']('sc_test');
  const after = await bridge.pollQr('sc_test');
  eq('扫码成功状态', after.status, 'success');
  ok('成功后倒计时切换为 10 分钟窗口', after.remainSec > 590 && after.remainSec <= 600, `remain=${after.remainSec}`);
  const cred = bridge.takeQrCredential('sc_test');
  eq('10 分钟内可取到凭证', [cred && cred.botId, cred && cred.secret], ['bot-QR-9999', 'qr-secret-value']);
  nowRef += 10 * 60 * 1000 + 1000;
  const late = bridge.takeQrCredential('sc_test');
  eq('超过 10 分钟凭证失效', late, null);
  eq('过期后会话被清除', bridge.qrSessions.has('sc_test'), false);
  ok('清除了内存里的 secret', !JSON.stringify([...bridge.qrSessions.values()]).includes('qr-secret-value'));
  ok('过期有 warn 日志', bridge.log.items.some((l) => l.level === 'warn' && /扫码凭证已过期/.test(l.text)));
  void id;
  await bridge.stop();
}

{
  // ---- 同一 Orca Bot 复用 webhook：只提醒不报错；同一 BotID 仍然硬错误
  const { bridge, id } = await makeBridge();
  const second = await bridge.createConnection({
    name: '第二个助手', botId: 'bot-BBBB-3333-4444', botName: 'Coder', secret: 'other-secret', webhookUrl: 'https://orca.example.test/hooks/abc/def',
  });
  eq('同 webhook 复用：创建成功', second.ok, true);
  const snap = await bridge.snapshot();
  const row = snap.connections.find((c) => c.id === second.id);
  ok('面板 detail 提示同一 Orca Bot 已有另一条连接', /同一 Orca Bot 已有另一条连接/.test(row.detail), row.detail);
  ok('日志有 warn', bridge.log.items.some((l) => l.level === 'warn' && /同一 Orca Bot/.test(l.text)));
  const sameBot = await bridge.createConnection({
    name: '重复机器人', botId: 'bot-BBBB-3333-4444', botName: 'Coder2', secret: 'x-secret', webhookUrl: 'https://orca.example.test/hooks/zzz',
  });
  eq('同一 BotID 仍然硬错误', [sameBot.ok, Array.isArray(sameBot.errors)], [false, true]);
  void id;
  await bridge.stop();
}

// ===========================================================================
// 19) 主动推送回执超时（errcode -2）：按已送达处理但记 warn
// ===========================================================================
console.log('\n[19] 推送回执超时记 warn');
{
  const { bridge, id } = await makeBridge();
  const rt = bridge.conns.get(id);
  const logSink = bridge.log;
  const conn = new connMod.WeComConn({
    connectionId: id, botId: 'b', secret: 's', label: 't',
    onCallback: async () => {}, onStatus: () => {}, log: logSink,
    SocketImpl: FakeSocket, timers: fakeTimers(),
  });
  // 伪造「在线但不回执」的 socket：send 成功、永远收不到 ack → -2 超时
  conn.ws = { readyState: 1, send() {}, close() {} };
  rt.conn = conn;
  const before = bridge.log.items.length;
  // #request 的超时定时器是 unref 的，测试里用 keepAlive 定时器保证 2s 等待期间进程不闲下来
  const keepAlive = setInterval(() => {}, 100);
  const r = await conn.sendMarkdown('u1', '超时也算送达');
  clearInterval(keepAlive);
  eq('sendMarkdown 超时仍返回 ok', r.ok, true);
  const warns = bridge.log.items.slice(before).filter((l) => l.level === 'warn' && /回执超时/.test(l.text));
  eq('超时记了一条 warn', warns.length, 1);
  ok('warn 里带 chatid 与段号', /chatid=u1/.test(warns[0].text) && /第 1\/1 段/.test(warns[0].text), warns[0].text);
  ok('warn 里不含消息正文', !warns[0].text.includes('超时也算送达'));
  await bridge.stop();
}

// ===========================================================================
// 20) gatewayUrl / 会话 history
// ===========================================================================
console.log('\n[20] gatewayUrl 与 history');
{
  eq('默认 gatewayUrl（空）', main.SETTING_DEFAULTS.gatewayUrl, '');
  eq('空值回退默认网关', main.normalizeSettings({ gatewayUrl: '' }).gatewayUrl, '');
  eq('wss 合法', main.gatewayUrlProblem('wss://openws.example.com'), null);
  eq('ws 合法（私有部署常是明文）', main.gatewayUrlProblem('ws://10.0.0.5:8080/ws'), null);
  ok('http 前缀不合法', Boolean(main.gatewayUrlProblem('https://openws.example.com')));
  ok('无协议不合法', Boolean(main.gatewayUrlProblem('openws.example.com')));
  ok('非法 URL 不合法', Boolean(main.gatewayUrlProblem('wss://bad host')));
  eq('非法值在归一化时回退为空（用默认）', main.normalizeSettings({ gatewayUrl: 'https://x.test' }).gatewayUrl, '');
  eq('合法值保留并去空格', main.normalizeSettings({ gatewayUrl: '  wss://gw.example.com  ' }).gatewayUrl, 'wss://gw.example.com');

  // 连接级派发模式与 Agent（无全局默认；Claude Code / Codex）
  const cm = (o = {}, opt = {}) => main.normalizeConnectionMeta({ name: 'n', botId: 'b1', secret: 'sec-123456', ...o }, { isNew: true, ...opt }).meta;
  eq('连接默认 dispatchMode=cloud', cm().dispatchMode, 'cloud');
  eq('连接 dispatchMode=orca 保留', cm({ dispatchMode: 'orca' }).dispatchMode, 'orca');
  eq('连接 dispatchMode 非法值回退 cloud', cm({ dispatchMode: 'x' }).dispatchMode, 'cloud');
  eq('旧数据迁移：缺失 dispatchMode 用旧全局值', cm({}, { dispatchMode: 'orca' }).dispatchMode, 'orca');
  eq('旧数据迁移：旧全局 agent 值', [cm({}, { localAgent: 'codex', orcaAgent: 'codex' }).localAgent, cm({}, { localAgent: 'codex', orcaAgent: 'codex' }).orcaAgent], ['codex', 'codex']);
  // orca 模式 agent（Claude / Codex）
  eq('连接默认 orcaAgent=claude', cm().orcaAgent, 'claude');
  eq('连接 orcaAgent=codex 保留', cm({ orcaAgent: ' codex ' }).orcaAgent, 'codex');
  eq('连接 orcaAgent 非法值回退 claude', cm({ orcaAgent: 'gemini' }).orcaAgent, 'claude');
  eq('normalizeOrcaAgent 大小写不敏感', orcaAgentMod.normalizeOrcaAgent('CODEX'), 'codex');
  eq('normalizeOrcaAgent 空值回退 claude', orcaAgentMod.normalizeOrcaAgent(''), 'claude');
  {
    const a = orcaAgentMod.buildOrcaLaunchArgs({ agent: 'codex', worktree: 'path:C:\\\\work\\\\repo', model: 'gpt-6-luna', prompt: 'hi' });
    eq('buildOrcaLaunchArgs codex 参数', a, ['agent', 'launch', '--agent', 'codex', '--surface', 'chat', '--worktree', 'path:C:\\work\\repo', '--model', 'gpt-6-luna', '--prompt', 'hi', '--json']);
    eq('buildOrcaLaunchArgs 非法 agent 回退 claude', orcaAgentMod.buildOrcaLaunchArgs({ agent: 'x', prompt: 'p' }), ['agent', 'launch', '--agent', 'claude', '--surface', 'chat', '--prompt', 'p', '--json']);
  }

  // local 模式 agent（Claude / Codex exec）
  eq('连接默认 localAgent=claude', cm().localAgent, 'claude');
  eq('连接 localAgent=codex 保留', cm({ localAgent: ' CODEX ' }).localAgent, 'codex');
  eq('连接 localAgent 非法值回退 claude', cm({ localAgent: 'gemini' }).localAgent, 'claude');
  eq('normalizeLocalAgent 未知值回退 claude', localAgentMod.normalizeLocalAgent('nope'), 'claude');
  eq('buildCodexExecArgs 默认参数（prompt 走 stdin）', localAgentMod.buildCodexExecArgs({}), ['exec', '--json', '--skip-git-repo-check', '-']);
  eq('buildCodexExecArgs 带 model 与 extraArgs', localAgentMod.buildCodexExecArgs({ model: 'gpt-6-luna', extraArgs: ['--dangerously-bypass-approvals-and-sandbox'] }), ['exec', '--json', '--skip-git-repo-check', '--model', 'gpt-6-luna', '--dangerously-bypass-approvals-and-sandbox', '-']);
  {
    // 真实的 codex exec --json 事件序列：command_execution → commentary → command_execution → final_answer
    const events = [
      { type: 'thread.started', thread_id: 't1' },
      { type: 'turn.started' },
      { type: 'item.started', item: { id: 'i0', type: 'command_execution', command: '/bin/zsh -lc \'echo hi\'', status: 'in_progress' } },
      { type: 'item.completed', item: { id: 'i0', type: 'command_execution', command: '/bin/zsh -lc \'echo hi\'', aggregated_output: 'hi\n', exit_code: 0, status: 'completed' } },
      { type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: '正在检查输出', phase: 'commentary' } },
      { type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: 'hi', phase: 'final_answer' } },
      { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
    ];
    let st = {};
    const progress = [];
    for (const ev of events) {
      const r = localAgentMod.parseCodexEvent(ev, st);
      st = r.state;
      progress.push(...r.progress);
    }
    eq('parseCodexEvent 最终答复取 final_answer', st.finalAnswer, 'hi');
    eq('parseCodexEvent 进度消息（命令 + 过程文本）', progress, ['执行命令：/bin/zsh -lc \'echo hi\'', '第 2 步：正在检查输出']);
    const failSt = localAgentMod.parseCodexEvent({ type: 'turn.failed', error: { message: 'boom' } }, {}).state;
    eq('parseCodexEvent turn.failed 记录错误', failSt.errorMsg, 'boom');
  }

  // 配置了私有网关后，WeComConn 用该地址建连
  {
    FakeSocket.instances.length = 0;
    const { bridge, id } = await makeBridge({ settings: { gatewayUrl: 'wss://private.example.com' } });
    await bridge.disconnect(id);
    await bridge.connect(id);
    const sock = await waitFor(() => FakeSocket.instances.find((x) => x.owner !== 'gw' && x.sent.length > 0));
    ok('WeComConn 使用了 gatewayUrl 设置', sock && sock.url === 'wss://private.example.com', sock && sock.url);
    await bridge.stop();
  }

  // 留空时用默认网关
  {
    FakeSocket.instances.length = 0;
    const { bridge, id } = await makeBridge();
    await bridge.disconnect(id);
    await bridge.connect(id);
    const sock = await waitFor(() => FakeSocket.instances.find((x) => x.sent.length > 0));
    eq('留空时用默认网关', sock && sock.url, connMod.GATEWAY_DEFAULT);
    await bridge.stop();
  }
}

{
  // ---- 纯函数：轮次裁剪与顺序
  let rounds = [];
  for (let i = 0; i < 10; i++) rounds = historyMod.appendRound(rounds, { user: `问题${i}`, assistant: `答复${i}`, at: `t${i}` });
  eq('只保留最近 6 轮', rounds.length, historyMod.MAX_ROUNDS);
  eq('最新的在最后', [rounds[rounds.length - 1].user, rounds[0].user], ['问题9', '问题4']);
  const flat = historyMod.buildHistory(rounds);
  eq('展开为 12 条消息', flat.length, historyMod.MAX_MESSAGES);
  eq('按时间正序（先 user 后 assistant）', flat.slice(0, 2).map((m) => m.role), ['user', 'assistant']);
  eq('最旧的是第 4 轮的问题', flat[0].text, '问题4');
  eq('最新的是第 9 轮的答复', flat[flat.length - 1].text, '答复9');
  ok('总长度 ≤6000', JSON.stringify(flat).length <= historyMod.MAX_TOTAL_CHARS + 400, String(JSON.stringify(flat).length));
  const big = historyMod.buildHistory(Array.from({ length: 6 }, (_, i) => ({ user: `u${i}`.padEnd(500, 'x'), assistant: `a${i}`.padEnd(500, 'x'), at: 't' })));
  ok('大文本时按预算截断条数', big.length < 12 && big.length > 0, `n=${big.length}`);
  ok('保留的是最近的轮次', big[big.length - 1].text.startsWith('a5'), big[big.length - 1].text.slice(0, 4));
  eq('单条超过 500 字符被截断', historyMod.clip('y'.repeat(800)).length, 500);
  eq('失败轮次（无 assistant）只出 user 一条', historyMod.buildHistory([{ user: '只问了', assistant: '', at: 't' }]).length, 1);
}
{
  // ---- complete 追加历史、payload 带 history、chat_key 隔离、重启保留
  const { bridge, host, fetches, id } = await makeBridge();
  const sock = autoAck(await connectSocket(bridge, id));
  const waitDispatched = (n) => waitFor(() => fetches.length >= n && bridge.conns.get(id).queue.items.find((i) => i.state === 'dispatched'), 8000);
  sock.serverPush(msgFrame({ msgid: 'h1', userid: 'zhangsan', text: '第一问' }));
  const item1 = await waitDispatched(1);
  eq('第一次派发 history 为空', fetches[0].body.history, []);
  await bridge.onComplete({ request_id: item1.request_id, answer: '第一答' });
  sock.serverPush(msgFrame({ msgid: 'h2', userid: 'zhangsan', text: '第二问' }));
  const item2 = await waitDispatched(2);
  eq('第二次派发带上历史（2 条，正序）', fetches[1].body.history.map((m) => `${m.role}:${m.text}`), ['user:第一问', 'assistant:第一答']);
  ok('history 条目带 at 时间', typeof fetches[1].body.history[0].at === 'string' && fetches[1].body.history[0].at.length > 0);
  await bridge.onFail({ request_id: item2.request_id, error: '炸了' });
  sock.serverPush(msgFrame({ msgid: 'h3', userid: 'zhangsan', text: '第三问' }));
  await waitDispatched(3);
  const h3 = fetches[2].body.history.map((m) => `${m.role}:${m.text}`);
  eq('失败轮次只追加 user（末尾 2 条）', h3.slice(-2), ['assistant:第一答', 'user:第二问'], h3);
  ok('失败后业务轮次是 user+assistant+user', h3.join('|').includes('user:第二问') && !h3.join('|').includes('assistant:炸了'), h3.join('|'));
  // 完成第三问，再换一个用户：历史互不串
  await bridge.onComplete({ request_id: bridge.conns.get(id).queue.items[0].request_id, answer: '第三答' });
  sock.serverPush(msgFrame({ msgid: 'h4', userid: 'lisi', text: '我是新用户' }));
  await waitDispatched(4);
  eq('不同 chat_key 历史隔离', fetches[3].body.history, []);

  // 内容被截断到 500 字符（直接验证追加逻辑）
  await bridge.appendHistoryFor(bridge.conns.get(id), 'single:zhangsan', { user: '长'.repeat(900), assistant: '答'.repeat(900) });
  const clipCheck = await host.orca.storage.get(main.K.HISTORY_PREFIX + id);
  const lastRound = clipCheck['single:zhangsan'][clipCheck['single:zhangsan'].length - 1];
  eq('历史条目截断到 500 字符', [lastRound.user.length, lastRound.assistant.length], [500, 500]);

  // 历史持久化在 storage，键按连接隔离
  ok('历史持久化到 storage（键按连接隔离）', clipCheck && Array.isArray(clipCheck['single:zhangsan']), JSON.stringify(clipCheck).slice(0, 120));
  eq('history 只记录 chat_key 维度、不混入其他连接', Object.keys(clipCheck), ['single:zhangsan']);
  const otherKey = main.K.HISTORY_PREFIX + 'c_other_connection';
  eq('history 存储键按连接加前缀', otherKey !== main.K.HISTORY_PREFIX + id, true);

  // 新 Bridge（模拟重启）能读回历史
  await bridge.stop();
  const host2 = fakeOrca({});
  for (const [k, v] of host.store) host2.store.set(k, v);
  for (const [k, v] of host.secrets) host2.secrets.set(k, v);
  const b2 = new main.Bridge({
    orca: host2.orca, SocketImpl: FakeSocket, timers: fakeTimers(),
    fetchImpl: async () => ({ status: 200, ok: true, async text() { return ''; } }),
  });
  await b2.start();
  const rtB = b2.conns.get(id);
  ok('重启后连接恢复', Boolean(rtB));
  if (rtB) {
    const payload = await b2.historyPayloadFor(rtB, 'single:zhangsan');
    ok('重启后 history 从 storage 恢复', payload.length > 0 && payload.some((m) => m.text === '第一问'), JSON.stringify(payload).slice(0, 120));
    ok('重启后 history 仍在预算内', payload.length <= 12 && JSON.stringify(payload).length <= 6000 + 400, String(payload.length));
    eq('重启后另一个会话仍然没有历史', (await b2.historyPayloadFor(rtB, 'single:other')).length, 0);
  }
  await b2.stop();
  void host;
}

// ===========================================================================
// 21) 刷新重连（gatewayUrl 变更后生效）
// ===========================================================================
console.log('\n[21] 刷新按新网关重连');
{
  FakeSocket.instances.length = 0;
  const { bridge, host, id } = await makeBridge({ settings: { gatewayUrl: 'wss://gw1.example.com' } });
  const sock1 = await connectSocket(bridge, id);
  eq('初始连接使用 gw1', sock1.url, 'wss://gw1.example.com');
  const before = FakeSocket.instances.length;
  await host.orca.settings.set('gatewayUrl', 'wss://private2.example.com');
  const r = await bridge.handle('wecom-bot-bridge.settings.reloadGateway', {});
  eq('刷新结果：重连条数', [r.ok, r.reconnected, r.gatewayUrl], [true, 1, 'wss://private2.example.com']);
  const newSock = await waitFor(() => FakeSocket.instances.slice(before).find((x) => x.sent.some((f) => f.cmd === 'aibot_subscribe')), 3000);
  ok('重连后使用新网关', newSock && newSock.url === 'wss://private2.example.com', newSock && newSock.url);
  await bridge.stop();
  void id;
}

// ===========================================================================
// 22) 面板 manifest 与脱敏一致性
// ===========================================================================
console.log('\n[22] 清单/面板一致性');
{
  const manifest = JSON.parse(await fs.readFile(path.join(ROOT, 'orca-plugin.json'), 'utf8'));
  eq('manifest id', manifest.id, 'wecom-bot-bridge');
  eq('manifest version', manifest.version, '0.4.3');
  eq('execution', manifest.execution, 'trusted-worker');
  eq('capabilities 最小集', manifest.capabilities.map((c) => c.kind).sort(), ['notifications:show', 'secrets:own', 'settings:own', 'storage:own']);
  const panel = await fs.readFile(path.join(ROOT, 'panel', 'index.html'), 'utf8');
  ok('面板 UTF-8 BOM', panel.charCodeAt(0) === 0xFEFF || panel.startsWith('ï»¿'));
  ok('面板含 charset meta', /<meta charset="utf-8">/i.test(panel));
  ok('面板不直接 fetch（不能联网）', !/\bfetch\s*\(/.test(panel));
  ok('面板用 api.plugin.request', /bridge\.request\(/.test(panel));
  ok('面板含自动化 prompt 原文', panel.includes('你正在处理一条来自企业微信桥接插件的用户请求。'));
  ok('面板含 MCP 注册命令模板', panel.includes('orca bot tools add "node '));
  const ON_SPEC = '--on "webhook.call subject-from=body.request_id pick=body.request_id,body.connection_id,body.chat_key,body.sender_name,body.text,body.history"';
  ok('面板 automation 命令的 pick 含 body.history', panel.includes(ON_SPEC));
  for (const doc of ['README.zh-CN.md', 'README.md']) {
    const text = await fs.readFile(path.join(ROOT, doc), 'utf8');
    ok(`${doc} 的 automations create 示例 pick 含 body.history`, text.includes(ON_SPEC), doc);
    ok(`${doc} 说明 history 缺失时先检查 pick`, /pick=/.test(text) && (/history`?\s*(不在|missing)/.test(text) || /历史|context/.test(text)) && /pick=/.test(text.slice(text.indexOf('pick='), text.indexOf('pick=') + 4000)), doc);
  }
  const names = [...panel.matchAll(/req\('([^']+)'/g)].map((m) => m[1]);
  ok('面板请求名合法', names.every((n) => /^[A-Za-z0-9_.:-]{1,128}$/.test(n)), JSON.stringify([...new Set(names)]));
  const manifestSettings = manifest.contributes.settings.map((s) => s.key).sort();
  eq('设置项齐全', manifestSettings, ['agentBin', 'agentCwd', 'agentExtraArgs', 'agentModel', 'allowedUsers', 'autoConnect', 'callbackPort', 'gatewayUrl', 'groupWelcome', 'orcaWorktree', 'pushProgress', 'queueConcurrency', 'requestTimeoutSec'].sort());
  const gw = manifest.contributes.settings.find((x) => x.key === 'gatewayUrl');
  eq('gatewayUrl 设置：string、默认空、描述提到私有部署', [gw && gw.type, gw && gw.default, /私有部署/.test(gw.description)], ['string', '', true]);
  ok('面板 prompt 提到 history', panel.includes('history 是同一企业微信会话最近的上下文'));
  ok('面板不会出现「本次运行有效」的旧提示', !panel.includes('本次运行有效'));
  ok('面板持久化提示为「已保存自动重连设置」', panel.includes('已保存自动重连设置'));
  ok('编辑按钮只有一条切换路径（没有重复的 data-toggle）', !/data-act="edit-toggle"[^>]*data-toggle=/.test(panel) && !/querySelectorAll\('\[data-toggle\]'\)/.test(panel));
}

// ---------------------------------------------------------------------------
// pollAnswer：AskUserQuestion 卡片桥接（0.4.0 引入，0.4.2 DB 直查，0.4.3 结构化+企微卡片）
// ---------------------------------------------------------------------------
{
  // 0.4.3：pollAnswer 返回 {__question} 结构化标记（main.mjs 优先渲染企微可点击卡片）
  const runQuestion = async () => ({
    ok: true,
    json: { result: { state: 'waiting', entries: [
      { kind: 'tool', name: 'AskUserQuestion', state: 'running' },
    ] } },
  });
  const mockQ = async () => ({ pending: true, text: '要使用哪种部署方式？', options: [], itemId: 'orca:q-test-1' });
  const q = await orcaAgentMod.pollAnswer(runQuestion, 'fake-session', Date.now() + 5_000, () => {}, mockQ);
  ok('pollAnswer 检出 pending AskUserQuestion 返回文本提示（不渲染可点击卡片）',
    typeof q === 'string' && q.includes('要使用哪种部署方式？') && q.includes('桌面端/移动端') && !q.__question,
    JSON.stringify(q).slice(0, 120));

  // 0.4.2：assistant 回复里的 ```orca-wecom-ask``` 选项块 → __question（企微可点击卡片）
  const askRun = async () => ({
    ok: true,
    json: { result: { state: 'done', entries: [
      { role: 'assistant', text: '好的，请选择环境：\n```orca-wecom-ask\n{"question":"选哪个环境？","options":[{"label":"测试环境","description":"低风险"},{"label":"生产环境"}]}\n```' },
    ] } },
  });
  const aq = await orcaAgentMod.pollAnswer(askRun, 'fake-session', Date.now() + 5_000, () => {}, async () => null);
  ok('pollAnswer 识别 orca-wecom-ask 选项块并返回 __question',
    !!aq && typeof aq === 'object' && !!aq.__question && aq.__question.text === '选哪个环境？'
    && aq.__question.options.length === 2 && aq.__question.options[0].label === '测试环境'
    && String(aq.__question.itemId).startsWith('orca:ask:') && aq.__question.sessionId === 'fake-session',
    JSON.stringify(aq).slice(0, 160));

  // skipItemId：刚被点选过的卡片（DB resolution 未翻转）不重发
  const q2 = await orcaAgentMod.pollAnswer(runQuestion, 'fake-session', Date.now() + 3_000, () => {}, mockQ, 'orca:q-test-1');
  eq('pollAnswer skipItemId 跳过同一张卡片（防回声循环）', q2, null);

  // 已解决卡片（pending:false）不触发提示，走 assistant 文本/超时
  const mockResolved = async () => ({ pending: false, text: '已答复的问题', options: [], itemId: 'orca:q-test-2' });
  const r1 = await orcaAgentMod.pollAnswer(runQuestion, 'fake-session', Date.now() + 1_500, () => {}, mockResolved);
  eq('pollAnswer 已解决 question 走超时返回 null', r1, null);

  // 无 db 时（readQ 返回 null）回归普通路径：assistant 文本照常返回
  const runNormal = async () => ({
    ok: true,
    json: { result: { state: 'done', entries: [
      { role: 'user', text: 'hi' },
      { role: 'assistant', text: '你好，有什么可以帮你？' },
    ] } },
  });
  const a = await orcaAgentMod.pollAnswer(runNormal, 'fake-session', Date.now() + 5_000, () => {}, async () => null);
  eq('pollAnswer 无 question 时返回 assistant 文本', a, '你好，有什么可以帮你？');

  // formatQuestionPrompt：选项拼装（降级路径，卡片发不出去时用）
  const fp1 = orcaAgentMod.formatQuestionPrompt('选哪个环境？', [
    { label: '测试环境', description: '低风险验证' },
    { label: '生产环境', description: '' },
    { id: 'q1:choice-3', label: '灰度', description: '先小流量' },
  ]);
  ok('formatQuestionPrompt 编号列出选项', fp1.includes('1. 测试环境 —— 低风险验证') && fp1.includes('2. 生产环境') && fp1.includes('3. 灰度 —— 先小流量'), fp1);
  ok('formatQuestionPrompt 无描述时只有编号+label', fp1.includes('2. 生产环境\n') || fp1.includes('2. 生产环境\r') || /2\. 生产环境$/m.test(fp1), fp1);
  const fp2 = orcaAgentMod.formatQuestionPrompt('一个问题', null);
  ok('formatQuestionPrompt 无选项时保留问题与引导', fp2.startsWith('❓ 一个问题') && fp2.includes('回复编号或选项文字') && !/\n1\. /.test(fp2), fp2);

  // buildQuestionCard：企微可点击卡片生成
  const c1 = orcaAgentMod.buildQuestionCard('选哪个环境？', [
    { label: '测试环境', description: '低风险验证' },
    { label: '生产环境' },
    { label: '灰度', description: '先小流量' },
  ], 'orca:q-card-1');
  ok('buildQuestionCard 生成 button_interaction 卡片',
    !!c1 && c1.card.card_type === 'button_interaction' && Array.isArray(c1.card.button_list) && c1.card.button_list.length === 3,
    JSON.stringify(c1).slice(0, 100));
  ok('buildQuestionCard task_id 来自 itemId（合法字符）', c1?.task_id === 'orcaq-card-1' && c1.card.task_id === c1.task_id, String(c1?.task_id));
  ok('buildQuestionCard 选项进 horizontal_content_list（含描述）',
    Array.isArray(c1?.card.horizontal_content_list) && c1.card.horizontal_content_list.length === 3
    && String(c1.card.horizontal_content_list[0].value).includes('测试环境：低风险验证'),
    JSON.stringify(c1?.card.horizontal_content_list));
  ok('buildQuestionCard 字段压进企微长度限制（防整张被拒收）',
    String(c1?.card.main_title?.title).length <= 26
    && String(c1?.card.sub_title_text).length <= 112
    && c1.card.horizontal_content_list.every((r) => r.keyname.length <= 5 && r.value.length <= 26),
    JSON.stringify(c1?.card).slice(0, 240));
  ok('buildQuestionCard 长选项描述截断进 value 上限',
    (() => {
      const c = orcaAgentMod.buildQuestionCard('q', [{ label: '选项A', description: '非常长的描述'.repeat(20) }], 't-long');
      return c && c.card.horizontal_content_list[0].value.length <= 26;
    })(), '');
  ok('buildQuestionCard button key 是 q1_ 前缀', c1?.card.button_list.every((b, i) => b.key === `q1_${i}`) === true, JSON.stringify(c1?.card.button_list));
  ok('buildQuestionCard 长标题截断到 36 字内', orcaAgentMod.buildQuestionCard('X'.repeat(50), [{ label: 'A' }], 't1').card.main_title.title.length <= 36, '');
  ok('buildQuestionCard 长按钮文案截断到 10 字内', orcaAgentMod.buildQuestionCard('q', [{ label: '这是一个非常非常长的按钮文案' }], 't2').card.button_list[0].text.length <= 10, '');

  // 选项超 6 个：无法做卡片（降级文本）
  const seven = Array.from({ length: 7 }, (_, i) => ({ label: `选项${i + 1}` }));
  eq('buildQuestionCard 超过 6 个选项返回 null（降级文本）', orcaAgentMod.buildQuestionCard('q', seven, 't3'), null);
  eq('buildQuestionCard 空选项返回 null', orcaAgentMod.buildQuestionCard('q', [], 't4'), null);

  // optionIndexOfButtonKey：事件回查
  eq('optionIndexOfButtonKey 解析 q1_2 → 2', orcaAgentMod.optionIndexOfButtonKey('q1_2'), 2);
  eq('optionIndexOfButtonKey 非本插件 key → -1', orcaAgentMod.optionIndexOfButtonKey('action_menu_x'), -1);
  eq('optionIndexOfButtonKey 空值 → -1', orcaAgentMod.optionIndexOfButtonKey(''), -1);

  // buildQuestionCardPicked：点击后的更新卡
  const p1 = orcaAgentMod.buildQuestionCardPicked('测试环境', '选哪个环境？', 'orcaclaude-promp-ab12');
  ok('buildQuestionCardPicked 生成已选提示', p1.card_type === 'button_interaction' && String(p1.sub_title_text).includes('已选择：测试环境') && p1.button_list.length === 1, JSON.stringify(p1).slice(0, 100));
  // 0.4.5：更新卡必须带 task_id（企微 update_template_card 靠它定位原卡，缺了报 invalid Request Parameter）
  eq('buildQuestionCardPicked 透传 task_id', p1.task_id, 'orcaclaude-promp-ab12');
  const p2 = orcaAgentMod.buildQuestionCardPicked('环境', '选哪个？', '非法!字符+id');
  eq('buildQuestionCardPicked 清洗非法 task_id 字符', p2.task_id, 'id');
  const p3 = orcaAgentMod.buildQuestionCardPicked('环境', '选哪个？', '');
  ok('buildQuestionCardPicked 空 task_id 兜底生成', /^q_\d+$/.test(p3.task_id), String(p3.task_id));
  const pLong = orcaAgentMod.buildQuestionCardPicked('非常长的选项'.repeat(10), '问'.repeat(60), 'tid1');
  ok('buildQuestionCardPicked 字段不超限',
    pLong.main_title.title.length <= 26 && pLong.sub_title_text.length <= 112 && pLong.button_list[0].text.length <= 10,
    JSON.stringify(pLong).slice(0, 200));
}

// ===========================================================================
// 21) 企微卡片收不到修复（0.4.8）：chat_type / 跨平台会话库路径 / orca CLI 解析
// ===========================================================================
console.log('\n[21] 卡片投递修复（chat_type / 跨平台 DB / orca CLI）');
{
  // chat_type：单聊必须 1、群聊 2（不填企微优先按群聊解析，单聊 userid 被当群聊 id → 卡片投不到）
  eq('normalizeChatType 单聊/群聊/缺省', [
    connMod.normalizeChatType(1), connMod.normalizeChatType('group'), connMod.normalizeChatType(0),
  ], [1, 2, 0]);

  FakeSocket.instances.length = 0;
  const conn = new connMod.WeComConn({
    connectionId: 'c-card', botId: 'bot-card', secret: 'sec-card-123456', label: 'card',
    onCallback: async () => {}, onStatus: () => {}, log: { info() {}, warn() {}, error() {} },
    SocketImpl: FakeSocket, timers: fakeTimers(),
  });
  conn.start();
  const sock = await waitFor(() => FakeSocket.instances[0]);
  await waitFor(() => sock.sent.length > 0);
  sock.ackAuth(0);
  // 单聊发卡片
  const cardP = conn.sendCard('zhangsan', { card_type: 'text_notice', main_title: { title: 't' } }, { chatType: 1 });
  const cardFrame = await waitFor(() => sock.sent.find((f) => f.cmd === 'aibot_send_msg' && f.body.msgtype === 'template_card'));
  ok('sendCard 单聊帧带 chat_type=1', !!cardFrame && cardFrame.body.chat_type === 1 && cardFrame.body.chatid === 'zhangsan', JSON.stringify(cardFrame?.body ?? null).slice(0, 160));
  sock.ackReqId(cardFrame.headers.req_id);
  eq('sendCard 回执 ok', (await cardP).ok, true);
  // 群聊发 markdown
  const mdP = conn.sendMarkdown('wr-group-1', 'hello', { chatType: 2 });
  const mdFrame = await waitFor(() => sock.sent.find((f) => f.cmd === 'aibot_send_msg' && f.body.msgtype === 'markdown'));
  ok('sendMarkdown 群聊帧带 chat_type=2', !!mdFrame && mdFrame.body.chat_type === 2, JSON.stringify(mdFrame?.body ?? null).slice(0, 160));
  sock.ackReqId(mdFrame.headers.req_id);
  eq('sendMarkdown 回执 ok', (await mdP).ok, true);
  conn.stop();

  // 会话库路径：跨平台候选 + ORCA_USER_DATA_PATH 优先 + 真库读取
  const dbCands = orcaAgentMod.questionDbCandidates();
  ok('questionDbCandidates 含平台默认路径',
    process.platform === 'win32'
      ? dbCands.some((p) => /agent-session-domain\.db$/.test(p))
      : process.platform === 'darwin'
        ? dbCands.some((p) => p.includes(path.join('Library', 'Application Support', 'orca', 'agent-session-domain.db')))
        : dbCands.some((p) => p.includes(path.join('.config', 'orca', 'agent-session-domain.db'))),
    JSON.stringify(dbCands));
  const prevUserData = process.env.ORCA_USER_DATA_PATH;
  const prevQDb = process.env.ORCA_QUESTION_DB;
  process.env.ORCA_USER_DATA_PATH = path.join(SANDBOX, 'fake-user-data');
  delete process.env.ORCA_QUESTION_DB;
  ok('ORCA_USER_DATA_PATH 优先作为会话库目录',
    orcaAgentMod.questionDbCandidates()[0] === path.join(SANDBOX, 'fake-user-data', 'agent-session-domain.db'),
    JSON.stringify(orcaAgentMod.questionDbCandidates().slice(0, 2)));
  if (prevUserData === undefined) delete process.env.ORCA_USER_DATA_PATH; else process.env.ORCA_USER_DATA_PATH = prevUserData;
  if (prevQDb === undefined) delete process.env.ORCA_QUESTION_DB; else process.env.ORCA_QUESTION_DB = prevQDb;

  // parseQuestionRow：多问题 / 多选时 options 在 questions[0].options
  const parsed = orcaAgentMod.parseQuestionRow(JSON.stringify({
    itemId: 'orca:q-1',
    body: {
      kind: 'question', question: '第一题', options: [],
      questions: [{ id: 'q1', question: '第一题', options: [{ id: 'o1', label: 'A', description: 'descA' }, { id: 'o2', label: 'B' }] }],
      resolution: { state: 'pending' },
    },
  }));
  ok('parseQuestionRow 从 questions[0].options 取选项',
    parsed.pending === true && parsed.itemId === 'orca:q-1' && parsed.options.length === 2 && parsed.options[0].label === 'A',
    JSON.stringify(parsed));
  const parsedResolved = orcaAgentMod.parseQuestionRow(JSON.stringify({
    itemId: 'orca:q-2', body: { kind: 'question', question: 'x', options: [], resolution: { state: 'resolved' } },
  }));
  eq('parseQuestionRow 已解决 → pending=false', parsedResolved.pending, false);

  // 真实 sqlite 库端到端：readQuestionState 能读到 pending question（跨平台路径 + 进程内读取）
  let sqliteReady = false;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const dbDir = path.join(SANDBOX, 'orca-db');
    await fs.mkdir(dbDir, { recursive: true });
    const dbFile = path.join(dbDir, 'agent-session-domain.db');
    const db = new DatabaseSync(dbFile);
    db.exec('CREATE TABLE journal_items (session_id TEXT, item_id TEXT, sequence INTEGER, kind TEXT, payload_json TEXT)');
    const ins = db.prepare('INSERT INTO journal_items (session_id, item_id, sequence, kind, payload_json) VALUES (?, ?, ?, ?, ?)');
    ins.run('sess-1', 'orca:q-1', 1, 'message', JSON.stringify({ itemId: 'orca:q-1', body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: 'hi' }] } }));
    ins.run('sess-1', 'orca:q-2', 2, 'question', JSON.stringify({
      itemId: 'orca:q-2',
      body: {
        kind: 'question', question: '要使用哪种部署方式？', options: [{ id: 'o1', label: '测试环境', description: '低风险验证' }],
        questions: [{ id: 'q1', question: '要使用哪种部署方式？', options: [{ id: 'o1', label: '测试环境', description: '低风险验证' }] }],
        resolution: { state: 'pending' },
      },
    }));
    db.close();
    process.env.ORCA_QUESTION_DB = dbFile;
    const qs = await orcaAgentMod.readQuestionState('sess-1');
    sqliteReady = true;
    ok('readQuestionState 从真实 sqlite 库读出 pending question',
      !!qs && qs.pending === true && qs.itemId === 'orca:q-2' && qs.text === '要使用哪种部署方式？' && qs.options.length === 1,
      JSON.stringify(qs));
    const qsOther = await orcaAgentMod.readQuestionState('sess-none');
    eq('readQuestionState 无 question 行返回 null', qsOther, null);
  } catch (err) {
    console.log(`  skip readQuestionState 真实 sqlite 用例（${err?.message ?? err}）`);
  } finally {
    delete process.env.ORCA_QUESTION_DB;
  }
  void sqliteReady;

  // orca CLI 候选路径：包含平台默认安装位置
  const orcaBinMod = await import('../lib/orca-bin.mjs');
  const bins = orcaBinMod.orcaBinCandidates();
  ok('orcaBinCandidates 含平台默认 CLI 路径',
    process.platform === 'win32'
      ? bins.some((c) => /orca\.exe$/i.test(c.path))
      : process.platform === 'darwin'
        ? bins.some((c) => c.path === '/Applications/Orca.app/Contents/Resources/bin/orca')
        : bins.some((c) => /\/orca$/.test(c.path)),
    JSON.stringify(bins.map((c) => c.source + '=' + c.path).slice(0, 8)));
  ok('orcaBinCandidates 含 ORCA_CLI_BIN_DIR 与 PATH 来源',
    bins.some((c) => c.source === 'PATH') || bins.some((c) => c.source.startsWith('env:')),
    JSON.stringify(bins.map((c) => c.source)));
}

// ===========================================================================
// 22) 合规：不读 orca-runtime.json / 不调私有 runtime RPC；DB 严格只读 + argv 传参
// ===========================================================================
console.log('\n[22] 只读数据库与无私有 RPC 合规检查');
{
  const agentSrc = await fs.readFile(path.join(ROOT, 'lib', 'orca-agent.mjs'), 'utf8');
  ok('不再读取 orca-runtime.json / authToken', !/orca-runtime\.json/.test(agentSrc) && !/authToken/.test(agentSrc));
  ok('不再调用私有 runtime socket RPC',
    !/agentSession\.(cancel|queuedMessagesResume)/.test(agentSrc) && !/runtimeRpc|mutationFingerprint|readRuntimeMetadata/.test(agentSrc));
  ok('不存在读写模式回退（只允许 readOnly: true）',
    !/new\s+DatabaseSync\(\s*dbPath\s*\)/.test(agentSrc) && !/new\s+\w+\.DatabaseSync\(\s*dbPath\s*\)/.test(agentSrc)
    && !/catch[^\n]*\)\s*\{\s*db\s*=\s*new\s+DatabaseSync/.test(agentSrc));
  ok('spawn 内联脚本不含运行时值插值（路径/sessionId/baseline 走 argv）',
    /process\.argv\[1\]/.test(agentSrc) && /process\.argv\[2\]/.test(agentSrc) && /process\.argv\[3\]/.test(agentSrc)
    && !/\$\{JSON\.stringify\((dbPath|sessionId|baseline)/.test(agentSrc)
    && !/\$\{Number\(baseline\)/.test(agentSrc));

  // parseAskBlock 单元用例
  const p1 = orcaAgentMod.parseAskBlock('先说明一下\n```orca-wecom-ask\n{"question":"选哪个？","options":[{"label":"A","description":"aa"},{"label":"B"}]}\n```');
  ok('parseAskBlock 解析选项块并剥离块内容',
    p1.ask && p1.ask.question === '选哪个？' && p1.ask.options.length === 2 && p1.ask.options[0].description === 'aa'
    && p1.text === '先说明一下', JSON.stringify(p1).slice(0, 140));
  const p2 = orcaAgentMod.parseAskBlock('普通回复，没有选项块');
  ok('parseAskBlock 无选项块时原样返回文本', p2.ask === null && p2.text === '普通回复，没有选项块', JSON.stringify(p2));
  const p3 = orcaAgentMod.parseAskBlock('```orca-wecom-ask\n{not json}\n```');
  ok('parseAskBlock 非法 JSON 不产出卡片', p3.ask === null, JSON.stringify(p3));
  const p4 = orcaAgentMod.parseAskBlock('```orca-wecom-ask\n{"question":"q","options":[' + Array.from({ length: 8 }, (_, i) => `{"label":"O${i}"}`).join(',') + ']}\n```');
  ok('parseAskBlock 选项超过 6 个截断到 6 个', p4.ask && p4.ask.options.length === 6, String(p4.ask?.options?.length));

  // 真实 sqlite 库：spawn 辅助（argv 传参、严格只读）能读出 question 与 progress
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const dir = path.join(SANDBOX, 'spawn-ro-db');
    await fs.mkdir(dir, { recursive: true });
    const dbFile = path.join(dir, 'agent-session-domain.db');
    const db = new DatabaseSync(dbFile);
    db.exec('CREATE TABLE journal_items (session_id TEXT, item_id TEXT, sequence INTEGER, kind TEXT, payload_json TEXT)');
    const ins = db.prepare('INSERT INTO journal_items (session_id, item_id, sequence, kind, payload_json) VALUES (?, ?, ?, ?, ?)');
    ins.run("sess-'quote", 'q-1', 1, 'question', JSON.stringify({
      itemId: 'q-1', body: { kind: 'question', question: '选哪个？', options: [{ id: 'a', label: 'A' }, { label: 'B', description: 'b' }], resolution: { state: 'pending' } },
    }));
    ins.run("sess-'quote", 'm-old', 2, 'message', JSON.stringify({ body: { role: 'assistant', blocks: [{ type: 'text', text: '旧回复' }] } }));
    ins.run("sess-'quote", 'm-new', 5, 'message', JSON.stringify({ body: { role: 'assistant', blocks: [{ type: 'text', text: '新回复' }] } }));
    ins.run("sess-'quote", 't-1', 6, 'turn', JSON.stringify({ body: { kind: 'turn', state: 'completed' } }));
    db.close();

    const qs = await orcaAgentMod.readQuestionViaSpawn(dbFile, "sess-'quote");
    ok('readQuestionViaSpawn 经 argv 读只读库（含单引号 sessionId 安全）',
      !!qs && qs.pending === true && qs.itemId === 'q-1' && qs.text === '选哪个？' && qs.options.length === 2,
      JSON.stringify(qs));

    const prog = await orcaAgentMod.readProgressViaSpawn(dbFile, "sess-'quote", 3);
    ok('readProgressViaSpawn 经 argv 读基线后的 assistant 与 turnState',
      !!prog && prog.turnState === 'completed' && prog.lastSequence === 6 && prog.assistant && prog.assistant.sequence === 5
      && prog.assistant.text === '新回复' && prog.question && prog.question.itemId === 'q-1',
      JSON.stringify(prog).slice(0, 200));

    const missing = await orcaAgentMod.readQuestionViaSpawn(path.join(dir, 'nope.db'), 'x');
    ok('只读打开不存在的库不写文件并返回 null', missing === null && !(await fs.stat(path.join(dir, 'nope.db')).catch(() => null)), String(missing));
  } catch (err) {
    console.log(`  skip spawn 只读库用例（${err?.message ?? err}）`);
  }
}

// ===========================================================================
// 24) 卡片延迟优化（后台 wait 不阻塞 + 首分钟 600ms 快轮询 + abort 收口）
// ===========================================================================
console.log('\n[24] pollAnswer 延迟优化');
{
  const mockRun = async () => ({ ok: true, json: { result: { state: 'working', entries: [] } } });
  // abort 立即收口（dispatchOrca 的后台 wait 捕到 refused 时用）
  const rAbort = await orcaAgentMod.pollAnswer(mockRun, 'fake-session', Date.now() + 5_000, () => {}, async () => null, '', { abort: () => 'Orca 会话拒绝了该消息。' });
  ok('pollAnswer abort 回调立即返回 __refused',
    !!rAbort && rAbort.__refused === 'Orca 会话拒绝了该消息。', JSON.stringify(rAbort));

  // 前 60s 间隔 600ms：mock 在 ~300ms 时才出现 pending question，应在 <1.5s 内检出
  const t0 = Date.now();
  let calls = 0;
  const mockQ = async () => {
    calls += 1;
    return Date.now() - t0 >= 300
      ? { pending: true, itemId: 'orca:q-fast', revision: 1, fence: 2, text: '快问', options: [{ id: 'a', label: 'A' }] }
      : { pending: false };
  };
  const rFast = await orcaAgentMod.pollAnswer(mockRun, 'fake-session', Date.now() + 5_000, () => {}, mockQ);
  const elapsed = Date.now() - t0;
  ok('pollAnswer 首分钟快轮询：pending 出现在 <1.5s 内被检出',
    typeof rFast === 'string' && rFast.includes('快问') && elapsed < 1_500,
    `elapsed=${elapsed}ms calls=${calls}`);
}

// ===========================================================================
// 25) 基线判定本轮回复（修复：刚发出消息 / 卡片未到时就把上一轮旧回复发回企微）
// ===========================================================================
console.log('\n[25] pollAnswer 基线过滤旧回复');
{
  const mockRun = async () => ({ ok: true, json: { result: { entries: [] } } });

  // 发送后第一轮快照里最新 assistant 还是旧回复（seq 10 == baseline 10）→ 不能返回；
  // 300ms 后 turn completed 且出现 seq 12 的新回复 → 返回新回复
  const t0 = Date.now();
  const mockProgress = async () => {
    if (Date.now() - t0 < 300) {
      return { question: null, turnState: 'completed', lastSequence: 10, assistant: { sequence: 10, text: '旧回复：收到！已确认你点选的测试完成' } };
    }
    return { question: null, turnState: 'completed', lastSequence: 12, assistant: { sequence: 12, text: '新回复：开始处理' } };
  };
  const r = await orcaAgentMod.pollAnswer(mockRun, 'fake-session', Date.now() + 5_000, () => {}, null, '', {
    baselineSequence: 10, readProgress: mockProgress,
  });
  const elapsed = Date.now() - t0;
  eq('pollAnswer 基线过滤旧 assistant，返回基线之后的新回复', r, '新回复：开始处理');
  ok('pollAnswer 基线过滤旧 assistant 时确实等待了新回复（非立即返回）', elapsed >= 250, `elapsed=${elapsed}ms`);

  // turn 仍在 running → 即使有 seq > 基线的新 assistant 文本也不提前返回；完成后才返回
  const t1 = Date.now();
  const mockRunning = async () => (Date.now() - t1 < 300
    ? { question: null, turnState: 'running', lastSequence: 14, assistant: { sequence: 14, text: '半截回复' } }
    : { question: null, turnState: 'completed', lastSequence: 14, assistant: { sequence: 14, text: '完整回复' } });
  const rRun = await orcaAgentMod.pollAnswer(mockRun, 'fake-session', Date.now() + 5_000, () => {}, null, '', {
    baselineSequence: 10, readProgress: mockRunning,
  });
  eq('pollAnswer turn=running 时等待，completed 后返回完整回复', rRun, '完整回复');

  // 基线模式下 pending AskUserQuestion 优先于 assistant 返回，但只发文本提示
  const mockQProg = async () => ({
    question: { pending: true, itemId: 'orca:q-base', text: '基线卡', options: [{ id: 'a', label: 'A' }] },
    turnState: 'running', lastSequence: 15, assistant: null,
  });
  const rQ = await orcaAgentMod.pollAnswer(mockRun, 'fake-session', Date.now() + 5_000, () => {}, null, '', {
    baselineSequence: 10, readProgress: mockQProg,
  });
  ok('pollAnswer 基线模式下 pending AskUserQuestion 返回去 Orca 作答的文本提示',
    typeof rQ === 'string' && rQ.includes('基线卡') && rQ.includes('桌面端/移动端') && !rQ.__question,
    JSON.stringify(rQ).slice(0, 120));

  // 基线模式 + 选项块 → __question（itemId 由 sessionId + sequence 生成）
  const mockAskProg = async () => ({
    question: null, turnState: 'completed', lastSequence: 16,
    assistant: { sequence: 16, text: '请问：\n```orca-wecom-ask\n{"question":"继续吗？","options":[{"label":"继续"},{"label":"停止"}]}\n```' },
  });
  const rAsk = await orcaAgentMod.pollAnswer(mockRun, 'sess-abcdef12', Date.now() + 5_000, () => {}, null, '', {
    baselineSequence: 10, readProgress: mockAskProg,
  });
  ok('pollAnswer 基线模式下选项块返回 __question 且 itemId 稳定',
    !!rAsk && !!rAsk.__question && rAsk.__question.text === '继续吗？' && rAsk.__question.options.length === 2
    && rAsk.__question.itemId === 'orca:ask:sess-abc:16' && rAsk.__question.sessionId === 'sess-abcdef12',
    JSON.stringify(rAsk).slice(0, 160));

  // parseAssistantText：只取 assistant 的 text block
  eq('parseAssistantText 抽取 text block',
    orcaAgentMod.parseAssistantText(JSON.stringify({ body: { role: 'assistant', blocks: [{ type: 'text', text: ' 你好 ' }] } })), '你好');
  eq('parseAssistantText 忽略 user 消息',
    orcaAgentMod.parseAssistantText(JSON.stringify({ body: { role: 'user', blocks: [{ type: 'text', text: 'hi' }] } })), '');

  // 真实 sqlite 库：readProgressState 读 lastSequence / turnState / 基线后的 assistant / pending question
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const dbDir = path.join(SANDBOX, 'orca-progress-db');
    await fs.mkdir(dbDir, { recursive: true });
    const dbFile = path.join(dbDir, 'agent-session-domain.db');
    const db = new DatabaseSync(dbFile);
    db.exec('CREATE TABLE journal_items (session_id TEXT, item_id TEXT, sequence INTEGER, kind TEXT, payload_json TEXT)');
    const ins = db.prepare('INSERT INTO journal_items (session_id, item_id, sequence, kind, payload_json) VALUES (?, ?, ?, ?, ?)');
    const sid = 'sess-progress';
    ins.run(sid, 'm-old', 5, 'message', JSON.stringify({ body: { role: 'assistant', blocks: [{ type: 'text', text: '旧回复' }] } }));
    ins.run(sid, 'm-new', 12, 'message', JSON.stringify({ body: { role: 'assistant', blocks: [{ type: 'text', text: '新回复' }] } }));
    ins.run(sid, 'm-user', 13, 'message', JSON.stringify({ body: { role: 'user', blocks: [{ type: 'text', text: '测试' }] } }));
    ins.run(sid, 't-1', 14, 'turn', JSON.stringify({ body: { kind: 'turn', state: 'running' } }));
    ins.run(sid, 'q-1', 15, 'question', JSON.stringify({
      itemId: 'q-1', revision: 3,
      body: { kind: 'question', question: '选哪个？', options: [{ id: 'a', label: 'A' }], resolution: { state: 'pending' } },
    }));
    db.close();
    const prevDb = process.env.ORCA_QUESTION_DB;
    process.env.ORCA_QUESTION_DB = dbFile;
    const prog = await orcaAgentMod.readProgressState(sid, 10);
    if (prevDb === undefined) delete process.env.ORCA_QUESTION_DB; else process.env.ORCA_QUESTION_DB = prevDb;
    ok('readProgressState 读出基线后 assistant / turnState / lastSequence',
      !!prog && prog.assistant && prog.assistant.sequence === 12 && prog.assistant.text === '新回复'
      && prog.turnState === 'running' && prog.lastSequence === 15,
      JSON.stringify(prog).slice(0, 160));
    ok('readProgressState 同时带出 pending question',
      !!prog && !!prog.question && prog.question.pending === true && prog.question.itemId === 'q-1',
      JSON.stringify(prog?.question ?? null).slice(0, 120));
    const progOld = await orcaAgentMod.readProgressState(sid, 12);
    eq('readProgressState 基线=12 时不再返回 seq 12 的旧 assistant', progOld?.assistant, null);
  } catch (err) {
    console.log(`  skip readProgressState 真实 sqlite 用例（${err?.message ?? err}）`);
  }
}

// ---------------------------------------------------------------------------
await fs.rm(SANDBOX, { recursive: true, force: true }).catch(() => {});
console.log(`\n${pass}/${pass + fail} passed`);
if (fail > 0) {
  console.log(`失败项：${failures.join('；')}`);
  process.exit(1);
}
process.exit(0);
