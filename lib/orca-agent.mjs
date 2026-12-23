// Orca 托管会话派发器：企微消息走 Orca CLI 在 worktree 上开/续 claude chat 会话。
//
//   orca agent launch --agent claude --worktree <wt> --surface chat --prompt <text> --json
//     → { outcome.sessionId }（新企微会话）
//   orca agent send orca_session_id:<id> --text <text> --json → { mutation.requestId }
//   orca agent wait <requestId> --timeout N --json → { status: done|timed_out|... }
//   orca agent read orca_session_id:<id> --limit N --json → { entries[], state }
//
// 设计：
//   · 每个企微会话（chat_key）绑定一个 Orca 会话 id（由调用方持久化），上下文由 Orca 原生维护
//   · 全参数数组 spawn，无 shell 拼接，防注入
//   · launch 后没有 requestId，统一用「轮询 read 直到 state=done 且出现新的 assistant 回复」收口
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import path from 'node:path';
import { resolveOrcaBin, buildOrcaEnv } from './orca-bin.mjs';

/** 每次调用包装一层：可选 bin 覆盖。 */
function makeRunner(binOverride) {
  return (args, { timeoutMs = 90_000 } = {}) => new Promise((resolve) => {
    const bin = binOverride || process.env.ORCA_CLI_BIN || resolveOrcaBin();
    let child;
    try {
      child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: buildOrcaEnv() });
    } catch (err) {
      resolve({ ok: false, error: `无法启动 orca CLI：${err?.message ?? err}` });
      return;
    }
    let out = '';
    let errOut = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      resolve({ ok: false, error: 'orca CLI 超时未返回。' });
    }, timeoutMs);
    child.stdout.on('data', (c) => { out += c.toString('utf8'); });
    child.stderr.on('data', (c) => { errOut += c.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: `orca CLI 启动失败（${bin}）：${err?.message ?? err}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const text = out.trim();
      let json = null;
      if (text.startsWith('{')) {
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
      }
      if (json && json.ok === false) {
        resolve({ ok: false, error: json.error?.message || String(json.error?.code || text.slice(0, 300)), code: json.error?.code });
        return;
      }
      if (code === 0 || json) resolve({ ok: true, json, raw: text });
      else resolve({ ok: false, error: `orca CLI 退出码 ${code}：${(errOut || text || '无输出').slice(0, 300)}` });
    });
  });
}

/** 每条投进 Orca 会话的消息都带这段桥接说明：引导 agent 走真工具而不是手写编号文本。
 *  背景：实测 agent 会「手写 Markdown 编号列表」模仿选择题（DB 无 kind=question 条目），
 *  插件无从桥接成企微卡片；只有真正调用 AskUserQuestion 才能变成可点击卡片。 */
export const WECHAT_BRIDGE_NOTE = [
  '',
  '---',
  '（系统桥接提示：此消息来自企业微信。若需要对方做选择，必须调用 AskUserQuestion 工具提问——',
  '它会变成企微里可点击的按钮卡片，对方点选后自动回传；不要手写 Markdown 编号列表代替。',
  '对方也可能直接回复文字，按正常消息处理即可。）',
].join('\n');

/**
 * 派发到 Orca 托管 chat 会话。
 * @param {object} opts
 * @param {string} opts.text            用户消息
 * @param {string} opts.chatKey         企微会话键（决定绑定哪个 Orca 会话）
 * @param {Map}    opts.sessions        chatKey → orcaSessionId（可持久化 Map；调用方负责写入）
 * @param {string} opts.worktree        worktree selector（如 id:<repo>::<path>）
 * @param {string} [opts.model]         launch 的 --model（可选）
 * @param {string} [opts.bin]           orca CLI 路径覆盖
 * @param {number} [opts.timeoutMs]     等待回合结束的总超时
 * @param {Function} [opts.onProgress]  (text) => void，已节流
 * @param {string}   [opts.skipItemId] 跳过该 itemId 的 pending 卡片（避免把已发过卡的那张
 *                                      再发一次：DB 里 resolution 未翻转前，新消息轮询也会读到它，
 *                                      企微会报 taskid has existed 拒绝）
 * @returns {Promise<{ok:true, answer, sessionId, created?}|{ok:false, error}>}
 */
export async function dispatchOrca({
  text,
  chatKey,
  sessions,
  worktree,
  model = '',
  bin = '',
  timeoutMs = 600_000,
  onProgress = () => {},
  skipItemId = '',
}) {
  const run = makeRunner(bin || '');
  const deadline = Date.now() + Math.max(60_000, timeoutMs);
  // 折叠多重反斜杠（PowerShell/JSON 转义常见失误 G:\\work → G:\work）
  const wt = worktree ? String(worktree).replace(/\\{2,}/g, '\\').trim() : '';

  // 1) 已有会话 → send；没有 → launch（prompt 随 launch 投递）
  let sessionId = sessions.get(chatKey) || '';
  let created = false;
  let requestId = '';
  // 发送前记录 journal 基线序列：之后只有 sequence > 基线的 assistant 才算本轮回复
  // （否则新消息刚发出时会把上一轮旧回复当本轮答案发回企微）
  let baselineSequence = null;

  if (sessionId) {
    onProgress('消息已转发到 Orca 会话');
    const snap = await readProgressState(sessionId, 0).catch(() => null);
    if (snap && Number.isFinite(Number(snap.lastSequence))) baselineSequence = Number(snap.lastSequence);
    // 消息尾附桥接说明：让 agent 走 AskUserQuestion 而不是手写编号文本（详见 WECHAT_BRIDGE_NOTE）
    const sent = await run(['agent', 'send', `orca_session_id:${sessionId}`, '--text', String(text ?? '') + WECHAT_BRIDGE_NOTE, '--json'], { timeoutMs: 60_000 });
    if (!sent.ok) {
      // 会话可能被关闭/替换（fenced/replaced）：重建一个新会话并重投
      onProgress('Orca 会话失效，正在重建');
      sessionId = '';
      baselineSequence = null;
    } else {
      requestId = sent.json?.result?.mutation?.requestId || '';
      // 会话若正停在 AskUserQuestion 上，新消息会排进 Queue 不派发；取消该问题卡让消息立刻送达
      const dismissed = await dismissQuestionPrompt(sessionId).catch(() => ({ ok: false }));
      // cancel 会在 journal 记下 user-stop，Orca 把 Queue 标为 paused —— 必须立刻 Resume 才会派发
      const resumed = await resumeQueuedMessages(sessionId, dismissed?.fence).catch(() => ({ ok: false }));
      if (dismissed?.ok && resumed?.ok && resumed.resumed) onProgress('已取消 Orca 问题卡并恢复队列，消息继续处理');
      else if (dismissed?.ok) onProgress('已取消 Orca 中待回答的问题卡，消息继续处理');
      else if (resumed?.ok && resumed.resumed) onProgress('已恢复 Orca 队列，消息继续处理');
    }
  }

  if (!sessionId) {
    const args = ['agent', 'launch', '--agent', 'claude', '--surface', 'chat'];
    if (wt) args.push('--worktree', wt);
    if (model) args.push('--model', String(model));
    args.push('--prompt', String(text ?? '') + WECHAT_BRIDGE_NOTE, '--json');
    const launched = await run(args, { timeoutMs: 120_000 });
    if (!launched.ok) return { ok: false, error: `在 Orca 中启动会话失败：${launched.error}` };
    sessionId = launched.json?.result?.outcome?.sessionId || '';
    if (!sessionId) return { ok: false, error: `Orca 未返回会话 id：${JSON.stringify(launched.json).slice(0, 300)}` };
    created = true;
    sessions.set(chatKey, sessionId);
    // 新会话没有历史消息，基线为 0（任何新 assistant 都算本轮）
    if (baselineSequence == null) baselineSequence = 0;
  }

  // 2) 官方 wait 只用来捕 refused，放到后台跑、不阻塞轮询。
  //    之前同步等 `wait --timeout 15`：只要回合没在 15s 内结束（包括 AskUserQuestion 弹卡），
  //    就会被白白挡住最多 15s 才开始检测卡片 → 企微收卡片延迟 8~16s。现在立刻进入 pollAnswer，
  //    wait 若返回 refused 由 abort 回调通知轮询立即收口。
  let refusedError = '';
  if (requestId) {
    run(['agent', 'wait', requestId, '--timeout', '15', '--json'], { timeoutMs: 45_000 }).then((waited) => {
      if (waited.ok && waited.json?.result?.status === 'refused') refusedError = 'Orca 会话拒绝了该消息。';
    }).catch(() => {});
  }

  // 3) 轮询：journal 快照 + 基线判定本轮新回复（或 AskUserQuestion 卡片），直到收口或超时
  const answer = await pollAnswer(run, sessionId, deadline, onProgress, readQuestionState, skipItemId, {
    abort: () => refusedError,
    baselineSequence,
  });
  if (answer && answer.__refused) return { ok: false, error: answer.__refused };
  if (answer == null) {
    return {
      ok: true,
      answer: '⏱️ Orca 会话还在处理中，稍后在 Orca 界面里查看完整回复（会话已绑定到工作区）。',
      sessionId,
      created,
    };
  }
  return { ok: true, answer, sessionId, created };
}

/** 轮询读取会话，返回最后一条 assistant 文本；超时返回 null。
 *  自适应间隔：前 60s 每 600ms 一次（`orca agent read` 实测约 80ms，低频轮询也能控制卡片延迟
 *  ≤0.6s），之后退避到 1.5s/3s，长任务不空转刷 CLI。
 *  AskUserQuestion 卡片检测：CLI read 的 entries 不含 question 条目（实测），改为每轮
 *  直查 journal_items（readQuestionState）；发现 pending 卡片立即返回结构化标记
 *  {__question:{text,options,itemId}}（main.mjs 优先渲染企微可点击卡片，失败降级文本），
 *  本回合收口 —— 用户在企微点按钮或回复编号/文字都会作为下一条 send 进会话，
 *  卡片被界面点选或 dismiss 都不影响后续轮次。
 *  hooks.abort(): 返回非空字符串时立即以 {__refused: 原因} 收口（用于后台 wait 捕获 refused）。
 *  hooks.baselineSequence: 发送前记录的 journal 基线序列（0.4.12 起用）。给了基线就走
 *  readProgressState 快照：只认 sequence > 基线的新 assistant 且 turn 已结束，避免把上一轮
 *  旧回复当作本轮答案（`orca agent read` 无 state 字段，旧逻辑会立刻返回旧 assistant）。 */
export async function pollAnswer(run, sessionId, deadline, onProgress, readQ = readQuestionState, skipItemId = '', hooks = {}) {
  let lastState = '';
  let notified = false;
  const started = Date.now();
  const baseline = hooks && hooks.baselineSequence !== null && hooks.baselineSequence !== undefined
    && Number.isFinite(Number(hooks.baselineSequence)) ? Number(hooks.baselineSequence) : null;
  const readProgress = typeof hooks?.readProgress === 'function' ? hooks.readProgress : readProgressState;
  const intervalFor = () => {
    const elapsed = Date.now() - started;
    if (elapsed < 60_000) return 600;
    if (elapsed < 180_000) return 1_500;
    return 3_000;
  };
  // 已回传过提示的 question itemId：Claude 可能连续多轮弹卡片，同一张只提示一次；
  // 卡片 resolve 后再弹新的（itemId 变化）才再次提示
  let lastPromptedItemId = '';
  while (Date.now() < deadline) {
    const aborted = typeof hooks?.abort === 'function' ? hooks.abort() : '';
    if (aborted) return { __refused: aborted };
    // 基线模式：直接看 journal 快照（问题卡 + turn 状态 + 基线后的新 assistant），
    // 不依赖 orca agent read（它没有 state 字段，会把上一轮旧回复当成本轮回复）。
    if (baseline != null) {
      const prog = await readProgress(sessionId, baseline).catch(() => null);
      if (prog) {
        const q = prog.question;
        if (q && q.pending && q.itemId && q.itemId !== lastPromptedItemId && q.itemId !== skipItemId) {
          lastPromptedItemId = q.itemId;
          return {
            __question: {
              text: String(q.text ?? '').trim() || '请选择',
              options: q.options ?? [],
              itemId: q.itemId,
              sessionId,
              revision: Number(q.revision) || 0,
              fence: Number(q.fence) || 0,
            },
          };
        }
        if (prog.turnState === 'running') {
          if (!notified) {
            onProgress('claude 正在 Orca 会话中处理…');
            notified = true;
          }
        } else if ((prog.turnState === 'completed' || prog.turnState === '')
          && prog.assistant && Number(prog.assistant.sequence) > baseline
          && String(prog.assistant.text || '').trim()) {
          return prog.assistant.text;
        }
        await sleep(intervalFor());
        continue;
      }
      // 读不到 journal（库不可用/无读权限）→ 退回下面的 read 轮询老逻辑
    }
    const read = await run(['agent', 'read', `orca_session_id:${sessionId}`, '--limit', '6', '--json'], { timeoutMs: 60_000 });
    if (read.ok) {
      const entries = read.json?.result?.entries ?? [];
      const state = read.json?.result?.state || '';
      lastState = state;
      // 1) AskUserQuestion 卡片检测：CLI read 不输出 question 条目（实测），唯一可靠来源是
      //    journal_items 直查 —— 每轮查一次最新卡片状态，pending 立即返回结构化标记，
      //    由 main.mjs 优先渲染成企微可点击卡片（buildQuestionCard），发不了卡片再降级文本。
      //    卡片被 Orca 界面 dismiss / resolve 都不会再触发（state≠pending）。
      const q = await readQ(sessionId);
      if (q && q.pending && q.itemId && q.itemId !== lastPromptedItemId && q.itemId !== skipItemId) {
        lastPromptedItemId = q.itemId;
        const qText = String(q.text ?? '').trim() || '请选择';
        return {
          __question: {
            text: qText,
            options: q.options ?? [],
            itemId: q.itemId,
            sessionId,
            revision: Number(q.revision) || 0,
            fence: Number(q.fence) || 0,
          },
        };
      }
      const lastAssistant = [...entries].reverse().find((e) => e.role === 'assistant' && e.text && e.text.trim());
      if (lastAssistant && state !== 'working') {
        return lastAssistant.text;
      }
      if (state === 'working' && !notified) {
        onProgress('claude 正在 Orca 会话中处理…');
        notified = true;
      }
    } else if (read.code === 'selector_unknown' || /unknown|not found/i.test(read.error || '')) {
      return null;   // 会话不存在了
    }
    await sleep(intervalFor());
  }
  return null;
}

/**
 * Orca 会话库（agent-session-domain.db）候选路径，按优先级：
 *   1) 环境变量 ORCA_QUESTION_DB（显式覆盖）
 *   2) 宿主注入的 ORCA_USER_DATA_PATH（Orca 传给插件 worker 的 userData 目录）
 *   3) 平台默认 userData 目录：
 *        Windows: %APPDATA%\orca\agent-session-domain.db
 *        macOS:   ~/Library/Application Support/orca/agent-session-domain.db
 *        Linux:   ${XDG_CONFIG_HOME:-~/.config}/orca/agent-session-domain.db
 * 之前只认 Windows 的 %APPDATA%，macOS/Linux 上永远返回 null → 卡片完全收不到。
 */
export function questionDbCandidates() {
  const out = [];
  const push = (p) => { if (p && !out.includes(p)) out.push(p); };
  push(process.env.ORCA_QUESTION_DB);
  const userData = process.env.ORCA_USER_DATA_PATH;
  if (userData) {
    push(path.join(userData, 'agent-session-domain.db'));
    push(path.join(userData, 'orca', 'agent-session-domain.db'));
  }
  const home = process.env.HOME || process.env.USERPROFILE || '';
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || (home ? path.join(home, 'AppData', 'Roaming') : '');
    if (appData) push(path.join(appData, 'orca', 'agent-session-domain.db'));
  } else if (process.platform === 'darwin') {
    if (home) push(path.join(home, 'Library', 'Application Support', 'orca', 'agent-session-domain.db'));
  } else {
    const cfg = process.env.XDG_CONFIG_HOME || (home ? path.join(home, '.config') : '');
    if (cfg) push(path.join(cfg, 'orca', 'agent-session-domain.db'));
  }
  return out;
}

/** 解析 journal_items 里最新 question 行的 payload_json。 */
export function parseQuestionRow(payloadJson) {
  const p = JSON.parse(payloadJson || '{}');
  const body = p.body || {};
  const resolution = body.resolution || {};
  const state = resolution.state || 'pending';
  const q0 = (Array.isArray(body.questions) && body.questions[0]) || {};
  const options = (Array.isArray(q0.options) && q0.options.length)
    ? q0.options
    : (Array.isArray(body.options) ? body.options : []);
  return {
    pending: state === 'pending',
    text: String(body.question || q0.question || q0.prompt || '').trim(),
    options,
    itemId: String(p.itemId || p.item_id || ''),
    // 回答/取消问题卡需要 expectedRevision（= payload 里的 revision）；fence 由 SQL 列补
    revision: Number(p.revision) || 0,
  };
}

const QUESTION_SQL = "SELECT payload_json FROM journal_items WHERE session_id = ? AND kind = 'question' ORDER BY sequence DESC LIMIT 1";
// owner_fence 列就是当前 runtimeFence（实测与 agent_session_records.lease.runtimeFence 一致），
// 取消问题卡时 envelope.expectedRuntimeFence 要用它；老库/测试夹具没有该列时退回 QUESTION_SQL。
const QUESTION_SQL_FENCE = "SELECT payload_json, owner_fence FROM journal_items WHERE session_id = ? AND kind = 'question' ORDER BY sequence DESC LIMIT 1";

/** node:sqlite 只尝试加载一次（worker 运行时可能是 Node / Electron-as-node / Bun）。 */
let sqliteMod;
async function loadNodeSqlite() {
  if (sqliteMod !== undefined) return sqliteMod;
  try {
    const m = await import('node:sqlite');
    sqliteMod = m && typeof m.DatabaseSync === 'function' ? m : null;
  } catch {
    sqliteMod = null;
  }
  return sqliteMod;
}

/**
 * 在 worker 进程内直接读库。成功返回结果（null = 没有 question 行），
 * 读库失败返回 undefined（让调用方走 spawn 兜底 / 换下一个候选路径）。
 */
async function readQuestionInProcess(dbPath, sessionId) {
  const mod = await loadNodeSqlite();
  if (!mod) return undefined;
  let db;
  try {
    db = new mod.DatabaseSync(dbPath, { readOnly: true });
    let rows;
    try {
      rows = db.prepare(QUESTION_SQL_FENCE).all(sessionId);
    } catch {
      rows = db.prepare(QUESTION_SQL).all(sessionId);
    }
    if (!rows.length) return null;
    const out = parseQuestionRow(rows[0].payload_json);
    if (rows[0].owner_fence !== undefined && rows[0].owner_fence !== null) out.fence = Number(rows[0].owner_fence) || 0;
    return out;
  } catch {
    return undefined;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/** spawn 一次性子进程读库（node:sqlite 不可用时的兜底；兼容 Electron-as-node / Bun）。 */
function readQuestionViaSpawn(dbPath, sessionId) {
  const script = `
    let DatabaseSync = null;
    try { DatabaseSync = require('node:sqlite').DatabaseSync; }
    catch (e) { try { DatabaseSync = require('bun:sqlite').DatabaseSync; } catch (e2) {} }
    if (!DatabaseSync) { process.stdout.write('null'); process.exit(0); }
    try {
      const dbPath = ${JSON.stringify(dbPath)};
      let db;
      try { db = new DatabaseSync(dbPath, { readOnly: true }); }
      catch (e) { db = new DatabaseSync(dbPath); }
      let rows;
      try { rows = db.prepare(${JSON.stringify(QUESTION_SQL_FENCE)}).all(${JSON.stringify(sessionId)}); }
      catch (e) { rows = db.prepare(${JSON.stringify(QUESTION_SQL)}).all(${JSON.stringify(sessionId)}); }
      let fence = 0;
      try {
        const rec = db.prepare('SELECT record_json FROM agent_session_records WHERE session_id = ?').get(${JSON.stringify(sessionId)});
        if (rec) fence = Number((JSON.parse(rec.record_json || '{}').lease || {}).runtimeFence) || 0;
      } catch (e) {}
      db.close();
      if (!rows.length) { process.stdout.write('null'); process.exit(0); }
      const p = JSON.parse(rows[0].payload_json || '{}');
      const body = p.body || {};
      const resolution = body.resolution || {};
      const state = resolution.state || 'pending';
      const q0 = (Array.isArray(body.questions) && body.questions[0]) || {};
      const options = (Array.isArray(q0.options) && q0.options.length) ? q0.options : (Array.isArray(body.options) ? body.options : []);
      const out = {
        pending: state === 'pending',
        text: String(body.question || q0.question || q0.prompt || '').trim(),
        options,
        itemId: String(p.itemId || p.item_id || ''),
        revision: Number(p.revision) || 0,
        fence: fence || Number(rows[0].owner_fence) || 0
      };
      process.stdout.write(JSON.stringify(out));
    } catch (e) { process.stdout.write('null'); }
  `;
  return new Promise((resolve) => {
    let child;
    const env = { ...process.env };
    // worker 跑在 Electron 里时 process.execPath 是 Orca 应用本体，必须带这个开关才按 Node 执行
    if (process.versions?.electron) env.ELECTRON_RUN_AS_NODE = '1';
    try {
      child = spawn(process.execPath, ['-e', script], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env });
    } catch { resolve(undefined); return; }
    let out = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } resolve(undefined); }, 10_000);
    child.stdout?.on('data', (d) => (out += d.toString('utf8')));
    child.on('error', () => { clearTimeout(timer); resolve(undefined); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const v = JSON.parse(out.trim());
        if (v === null) resolve(null);
        else if (v && typeof v === 'object' && !Array.isArray(v)) resolve(v);
        else resolve(undefined);
      } catch { resolve(undefined); }
    });
  });
}

/**
 * 从 Orca 会话库（agent-session-domain.db 的 journal_items）读最新 question 卡片状态。
 * agent read 的 CLI 输出不含 question 条目（实测 kind 只有 message/tool-call/turn），
 * 选项与 resolution 只存在底层 journal 里 —— 这里是卡片检测的唯一可靠来源。
 * 跨平台定位库文件；优先进程内 node:sqlite，不可用再 spawn 兜底。
 * 任何失败都返回 null，调用方降级为普通轮询（不阻塞主流程）。
 * @returns {Promise<{pending:boolean, text:string, options:Array, itemId:string}|null>}
 */
export async function readQuestionState(sessionId) {
  if (!sessionId) return null;
  for (const db of questionDbCandidates()) {
    let exists = false;
    try { exists = existsSync(db); } catch { /* ignore */ }
    if (!exists) continue;
    const inProc = await readQuestionInProcess(db, sessionId);
    if (inProc !== undefined) return inProc;
    const viaSpawn = await readQuestionViaSpawn(db, sessionId);
    if (viaSpawn !== undefined) return viaSpawn;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 本轮进度快照（修复「旧回复被当成本轮回复」）
// ---------------------------------------------------------------------------
// 背景：`orca agent read` 的 JSON 输出里没有 state 字段，旧 pollAnswer 判 `state !== 'working'`
// 恒为真 —— 消息刚 send 出去、Orca 还没产出新回复时，entries 里最后一条 assistant 是上一轮的
// 旧回复，会被立刻当成本轮答案发回企微（现象：企微还没收到卡片，就先收到了上一轮的文字回复）。
// 解决：用 journal_items 的 sequence 做基线 —— 发送前记录当前 MAX(sequence)，只有
// sequence > 基线的新 assistant 文本、且最新 turn 已不再 running 时，才算本轮回复。
const MAX_SEQ_SQL = "SELECT COALESCE(MAX(sequence), 0) AS s FROM journal_items WHERE session_id = ?";
const LATEST_TURN_SQL = "SELECT payload_json FROM journal_items WHERE session_id = ? AND kind = 'turn' ORDER BY sequence DESC LIMIT 1";
const ASSISTANT_MSGS_SQL = "SELECT sequence, payload_json FROM journal_items WHERE session_id = ? AND kind = 'message' AND sequence > ? ORDER BY sequence DESC LIMIT 30";

/** 从 journal message payload 里抽 assistant 文本（只取 text block）。 */
export function parseAssistantText(payloadJson) {
  try {
    const p = JSON.parse(payloadJson || '{}');
    const body = p.body || {};
    if (body.role !== 'assistant') return '';
    const blocks = Array.isArray(body.blocks) ? body.blocks : [];
    const texts = [];
    for (const b of blocks) {
      if (b && b.type === 'text' && typeof b.text === 'string' && b.text.trim()) texts.push(b.text);
    }
    if (texts.length) return texts.join('').trim();
    if (typeof body.text === 'string') return body.text.trim();
    return '';
  } catch { return ''; }
}

async function readProgressInProcess(dbPath, sessionId, baseline) {
  const mod = await loadNodeSqlite();
  if (!mod) return undefined;
  let db;
  try {
    db = new mod.DatabaseSync(dbPath, { readOnly: true });
    let question = null;
    try {
      let rows;
      try { rows = db.prepare(QUESTION_SQL_FENCE).all(sessionId); }
      catch { rows = db.prepare(QUESTION_SQL).all(sessionId); }
      if (rows.length) {
        question = parseQuestionRow(rows[0].payload_json);
        if (rows[0].owner_fence !== undefined && rows[0].owner_fence !== null) question.fence = Number(rows[0].owner_fence) || 0;
      }
    } catch { /* ignore */ }
    let lastSequence = 0;
    try {
      const row = db.prepare(MAX_SEQ_SQL).get(sessionId);
      lastSequence = Number(row?.s || 0) || 0;
    } catch { /* ignore */ }
    let turnState = '';
    try {
      const row = db.prepare(LATEST_TURN_SQL).get(sessionId);
      if (row) turnState = String((JSON.parse(row.payload_json || '{}').body || {}).state || '');
    } catch { /* ignore */ }
    let assistant = null;
    try {
      const rows = db.prepare(ASSISTANT_MSGS_SQL).all(sessionId, baseline);
      for (const r of rows) {
        const text = parseAssistantText(r.payload_json);
        if (text) { assistant = { sequence: Number(r.sequence) || 0, text }; break; }
      }
    } catch { /* ignore */ }
    return { question, turnState, lastSequence, assistant };
  } catch { return undefined; }
  finally { try { db?.close(); } catch { /* ignore */ } }
}

function readProgressViaSpawn(dbPath, sessionId, baseline) {
  const script = `
    let DatabaseSync = null;
    try { DatabaseSync = require('node:sqlite').DatabaseSync; }
    catch (e) { try { DatabaseSync = require('bun:sqlite').DatabaseSync; } catch (e2) {} }
    if (!DatabaseSync) { process.stdout.write('null'); process.exit(0); }
    try {
      const dbPath = ${JSON.stringify(dbPath)};
      let db;
      try { db = new DatabaseSync(dbPath, { readOnly: true }); }
      catch (e) { db = new DatabaseSync(dbPath); }
      const sid = ${JSON.stringify(sessionId)};
      const baseline = ${Number(baseline) || 0};
      const out = { question: null, turnState: '', lastSequence: 0, assistant: null };
      try {
        let rows;
        try { rows = db.prepare(${JSON.stringify(QUESTION_SQL_FENCE)}).all(sid); }
        catch (e) { rows = db.prepare(${JSON.stringify(QUESTION_SQL)}).all(sid); }
        if (rows.length) {
          const p = JSON.parse(rows[0].payload_json || '{}');
          const body = p.body || {};
          const resolution = body.resolution || {};
          const state = resolution.state || 'pending';
          const q0 = (Array.isArray(body.questions) && body.questions[0]) || {};
          out.question = {
            pending: state === 'pending',
            text: String(body.question || q0.question || q0.prompt || '').trim(),
            options: (Array.isArray(q0.options) && q0.options.length) ? q0.options : (Array.isArray(body.options) ? body.options : []),
            itemId: String(p.itemId || p.item_id || ''),
            revision: Number(p.revision) || 0,
            fence: Number(rows[0].owner_fence) || 0,
          };
        }
      } catch (e) {}
      try {
        const row = db.prepare(${JSON.stringify(MAX_SEQ_SQL)}).get(sid);
        out.lastSequence = Number((row && row.s) || 0) || 0;
      } catch (e) {}
      try {
        const row = db.prepare(${JSON.stringify(LATEST_TURN_SQL)}).get(sid);
        if (row) out.turnState = String(((JSON.parse(row.payload_json || '{}').body) || {}).state || '');
      } catch (e) {}
      try {
        const rows = db.prepare(${JSON.stringify(ASSISTANT_MSGS_SQL)}).all(sid, baseline);
        for (const r of rows) {
          let p; try { p = JSON.parse(r.payload_json || '{}'); } catch (e) { continue; }
          const body = p.body || {};
          if (body.role !== 'assistant') continue;
          const blocks = Array.isArray(body.blocks) ? body.blocks : [];
          const texts = [];
          for (const b of blocks) if (b && b.type === 'text' && typeof b.text === 'string' && b.text.trim()) texts.push(b.text);
          const text = (texts.length ? texts.join('').trim() : (typeof body.text === 'string' ? body.text.trim() : ''));
          if (text) { out.assistant = { sequence: Number(r.sequence) || 0, text }; break; }
        }
      } catch (e) {}
      db.close();
      process.stdout.write(JSON.stringify(out));
    } catch (e) { process.stdout.write('null'); }
  `;
  return new Promise((resolve) => {
    let child;
    const env = { ...process.env };
    if (process.versions?.electron) env.ELECTRON_RUN_AS_NODE = '1';
    try {
      child = spawn(process.execPath, ['-e', script], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env });
    } catch { resolve(undefined); return; }
    let out = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } resolve(undefined); }, 10_000);
    child.stdout?.on('data', (d) => (out += d.toString('utf8')));
    child.on('error', () => { clearTimeout(timer); resolve(undefined); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const v = JSON.parse(out.trim());
        if (v && typeof v === 'object' && !Array.isArray(v)) resolve(v);
        else resolve(undefined);
      } catch { resolve(undefined); }
    });
  });
}

/**
 * 读会话本轮进度快照：最新 question、最新 turn state、发送基线之后的新 assistant 文本。
 * @param {string} sessionId
 * @param {number} [baseline=0] 只看 sequence > baseline 的 assistant 消息
 * @returns {Promise<{question:object|null, turnState:string, lastSequence:number, assistant:{sequence:number,text:string}|null}|null>}
 */
export async function readProgressState(sessionId, baseline = 0) {
  if (!sessionId) return null;
  const b = Number.isFinite(Number(baseline)) ? Number(baseline) : 0;
  for (const db of questionDbCandidates()) {
    let exists = false;
    try { exists = existsSync(db); } catch { /* ignore */ }
    if (!exists) continue;
    const inProc = await readProgressInProcess(db, sessionId, b);
    if (inProc !== undefined) return inProc;
    const viaSpawn = await readProgressViaSpawn(db, sessionId, b);
    if (viaSpawn !== undefined) return viaSpawn;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 取消 Orca 里 pending 的 AskUserQuestion 卡片（让排队的选择/回复能继续送达）
// ---------------------------------------------------------------------------
// 背景：Orca 的安全模型只允许「桌面端/手机端的人」回答 agentSession.respondToQuestion
// （local-cli / 插件调用会被拒：Only a person using Orca desktop or mobile can answer
// agent session prompts）。企微卡片点选后我们只能 `orca agent send` 把选择当普通消息投进
// 会话；但 AskUserQuestion 还挂着时回合没结束，消息会进 Orca 的 Queue 一直不派发。
// 解决：send 之后通过本地 runtime socket 调 `agentSession.cancel`（带 prompt 目标，local-cli
// 允许）把问题卡 dismiss 掉 —— 问题卡变 cancelled，回合结束，排队的选择立刻作为新一轮送达，
// agent 正常继续（实测：选择消息 state waiting → dispatched，claude 正常回复）。

/** Orca runtime 元数据（orca-runtime.json）候选路径：与会话库同目录（userData）。 */
export function runtimeMetadataCandidates() {
  const out = [];
  const push = (p) => { if (p && !out.includes(p)) out.push(p); };
  push(process.env.ORCA_RUNTIME_METADATA);
  for (const db of questionDbCandidates()) push(path.join(path.dirname(db), 'orca-runtime.json'));
  return out;
}

/** 递归按键排序、去掉 undefined 的规范化 JSON（与 Orca 端 canonicalize 一致）。 */
function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(',')}}`;
}

/** Orca mutation envelope 的 payloadFingerprint：sha256(canonical({method, sessionId, fields}))。 */
export function mutationFingerprint(method, sessionId, fields) {
  return crypto.createHash('sha256').update(canonicalize({ method, sessionId, fields })).digest('hex');
}

/** 读 runtime 元数据（socket 路径 + authToken）。 */
function readRuntimeMetadata() {
  for (const file of runtimeMetadataCandidates()) {
    try {
      if (!existsSync(file)) continue;
      const meta = JSON.parse(readFileSync(file, 'utf8'));
      if (!meta || !meta.authToken) continue;
      const transports = Array.isArray(meta.transports) ? meta.transports : (meta.transport ? [meta.transport] : []);
      const t = transports.find((x) => x && (x.kind === 'unix' || x.kind === 'named-pipe') && x.endpoint);
      if (t) return { endpoint: t.endpoint, authToken: String(meta.authToken), runtimeId: meta.runtimeId || '' };
    } catch { /* 试下一个 */ }
  }
  return null;
}

/** 通过本地 runtime socket 发一次 RPC（换行分隔 JSON）。 */
function runtimeRpc(meta, method, params, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let sock;
    let settled = false;
    const done = (v) => { if (settled) return; settled = true; try { sock?.destroy(); } catch { /* ignore */ } resolve(v); };
    const timer = setTimeout(() => done({ ok: false, error: 'runtime RPC 超时' }), timeoutMs);
    try {
      sock = net.createConnection(meta.endpoint);
    } catch (err) {
      clearTimeout(timer);
      resolve({ ok: false, error: `连接 runtime socket 失败：${err?.message ?? err}` });
      return;
    }
    let buf = '';
    const id = crypto.randomUUID();
    sock.setEncoding('utf8');
    sock.on('connect', () => {
      try {
        sock.write(`${JSON.stringify({ id, authToken: meta.authToken, method, params })}\n`);
      } catch (err) {
        clearTimeout(timer);
        done({ ok: false, error: `写 runtime socket 失败：${err?.message ?? err}` });
      }
    });
    sock.on('data', (chunk) => {
      buf += chunk;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      clearTimeout(timer);
      let frame = null;
      try { frame = JSON.parse(buf.slice(0, i)); } catch { /* ignore */ }
      if (!frame) { done({ ok: false, error: 'runtime 返回了无法解析的响应' }); return; }
      if (frame.ok === false) {
        done({ ok: false, error: frame.error?.message || frame.error?.code || 'runtime RPC 失败' });
        return;
      }
      const result = frame.result;
      if (result && result.ok === false) {
        done({ ok: false, error: result.refusal?.message || result.refusal?.code || 'Orca 拒绝了该操作', refusal: result.refusal || null });
        return;
      }
      done({ ok: true, result });
    });
    sock.on('error', (err) => { clearTimeout(timer); done({ ok: false, error: `runtime socket 错误：${err?.message ?? err}` }); });
    sock.on('close', () => { if (!settled) { clearTimeout(timer); done({ ok: false, error: 'runtime socket 已关闭' }); } });
  });
}

/**
 * 把 Orca 会话里 pending 的 AskUserQuestion 卡片取消（dismiss），让排队中的消息继续派发。
 * 只在目标问题仍 pending 时动手；没有 pending 问题 / 定位不到 runtime / 失败都返回 ok:false，
 * 调用方按原流程继续（不阻塞）。
 * @param {string} sessionId
 * @param {{itemId?:string, revision?:number, fence?:number}} [target]
 * @returns {Promise<{ok:boolean, cancelled?:boolean, skipped?:boolean, error?:string}>}
 */
export async function dismissQuestionPrompt(sessionId, target = {}) {
  if (!sessionId) return { ok: false, error: 'missing sessionId' };
  let itemId = String(target.itemId || '');
  let revision = Number(target.revision) || 0;
  let fence = Number(target.fence) || 0;
  const q = await readQuestionState(sessionId);
  if (!q || !q.pending) return { ok: false, skipped: true, error: '没有待回答的问题卡片' };
  // 指定了 itemId 但最新 pending 已是另一张卡（或已解决）→ 不动手
  if (itemId && q.itemId && q.itemId !== itemId) return { ok: false, skipped: true, error: '目标问题卡已不是最新 pending' };
  if (!itemId) itemId = q.itemId || '';
  if (!revision) revision = Number(q.revision) || 0;
  if (!fence) fence = Number(q.fence) || 0;
  if (!itemId || !revision) return { ok: false, error: '缺少 question itemId/revision' };
  const meta = readRuntimeMetadata();
  if (!meta) return { ok: false, error: '找不到 Orca runtime 元数据（orca-runtime.json）' };
  const fields = { prompt: { itemId, expectedRevision: revision } };
  const params = {
    envelope: {
      sessionId,
      clientOperationId: `${Date.now()}-${crypto.randomBytes(16).toString('hex')}`,
      expectedRuntimeFence: fence || 1,
      payloadFingerprint: mutationFingerprint('agentSession.cancel', sessionId, fields),
    },
    ...fields,
  };
  const r = await runtimeRpc(meta, 'agentSession.cancel', params);
  if (!r.ok) return { ok: false, error: r.error };
  const cancelled = !!(r.result && r.result.value && r.result.value.cancelled);
  return { ok: true, cancelled, fence };
}

/** 读会话当前 lease.runtimeFence（没有 pending question 时也能拿到当前 fence）。读不到返回 0。 */
async function readRuntimeFence(sessionId) {
  if (!sessionId) return 0;
  const mod = await loadNodeSqlite();
  if (!mod) return 0;
  for (const db of questionDbCandidates()) {
    let exists = false;
    try { exists = existsSync(db); } catch { /* ignore */ }
    if (!exists) continue;
    let d;
    try {
      d = new mod.DatabaseSync(db, { readOnly: true });
      const row = d.prepare('SELECT record_json FROM agent_session_records WHERE session_id = ?').get(sessionId);
      const f = Number((JSON.parse(row?.record_json || '{}').lease || {}).runtimeFence) || 0;
      if (f) return f;
    } catch { /* 试下一个库 */ } finally {
      try { d?.close(); } catch { /* ignore */ }
    }
  }
  return 0;
}

/**
 * 解除 Orca 队列的暂停（等价于在 Orca 界面里点 Queue 上的「Resume」）。
 *
 * 背景：`agentSession.cancel` 的 prompt dismiss 在 journal 里记下一次 user-stop
 * （journal_chat_state.queue_manual_stop_json），Orca 会把 Queue 里的消息标成 paused，
 * 不再自动派发 —— 表现就是「企微消息进来后 Orca 里一直 Paused」，直到有人手动点 Resume。
 * 取消问题卡之后立刻调 `agentSession.queuedMessagesResume` 抬起暂停，排队的消息就能继续派发。
 * 没有暂停时 Orca 返回 resumed:false（安全空操作）。
 * @param {string} sessionId
 * @param {number} [fence] 期望的 runtime fence（默认用 dismiss 返回的 fence 或 1）
 * @returns {Promise<{ok:boolean, resumed?:boolean, error?:string}>}
 */
export async function resumeQueuedMessages(sessionId, fence = 0) {
  if (!sessionId) return { ok: false, error: 'missing sessionId' };
  const meta = readRuntimeMetadata();
  if (!meta) return { ok: false, error: '找不到 Orca runtime 元数据（orca-runtime.json）' };
  let f = Number(fence) || 0;
  if (!f) f = await readRuntimeFence(sessionId);
  const fields = {};
  const params = {
    envelope: {
      sessionId,
      clientOperationId: `${Date.now()}-${crypto.randomBytes(16).toString('hex')}`,
      expectedRuntimeFence: f || 1,
      payloadFingerprint: mutationFingerprint('agentSession.queuedMessagesResume', sessionId, fields),
    },
  };
  const r = await runtimeRpc(meta, 'agentSession.queuedMessagesResume', params);
  if (!r.ok) return { ok: false, error: r.error };
  const resumed = !!(r.result && r.result.value && r.result.value.resumed);
  return { ok: true, resumed };
}

/** 把 question 文本 + 选项格式化成企微提示。选项带编号，用户回复编号或原文都能对上。
 *  作为卡片的降级路径：template_card 发送失败或选项超过 6 个时走这里。 */
export function formatQuestionPrompt(text, opts) {
  let out = `❓ ${text.trim()}`;
  if (opts && opts.length) {
    const lines = opts.map((o, i) => {
      const label = String(o.label ?? o.id ?? `选项${i + 1}`).trim();
      const desc = String(o.description ?? '').trim();
      return desc ? `${i + 1}. ${label} —— ${desc}` : `${i + 1}. ${label}`;
    });
    out += `\n\n${lines.join('\n')}`;
  }
  out += `\n\n（Orca 会话正在等你选择：可直接回复编号或选项文字；也可在 Orca 界面点选卡片；卡片超时后会自动作为普通消息继续处理。）`;
  return out;
}

// ---------------------------------------------------------------------------
// 企微可点击问题卡片（template_card / button_interaction）
// ---------------------------------------------------------------------------

/** button_interaction 卡片按钮上限（企微协议硬限制）。 */
export const CARD_BUTTON_MAX = 6;

/** 企微模板卡片字段长度限制（超长会被判 invalid Request Parameter 整张拒收，
 *  用户侧表现为「卡片收不到」直接降级文本）。取官方建议值的保守上限。 */
export const CARD_LIMITS = Object.freeze({
  title: 26,        // main_title.title 建议 ≤26 字（应用消息文档 ≤36）
  subTitle: 112,    // sub_title_text 建议 ≤112 字
  buttonText: 10,   // button.text 建议 ≤10 字
  keyname: 5,       // horizontal_content_list.keyname 建议 ≤5 字
  value: 26,        // horizontal_content_list.value 建议 ≤26 字
});

/** 截断到 max 字以内（保留前 max-1 字 + …），并压平换行/连续空白。 */
export function clipCardText(s, max) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  return `${t.slice(0, Math.max(1, max - 1))}…`;
}

/** 选项按钮 key 前缀：事件回调里 template_card_event.event_key 形如 "q1_0"，
 *  解析回选项下标。q1_ 固定前缀 + 下标，避开用户自定义 key 撞车。 */
const OPT_KEY_PREFIX = 'q1_';

/**
 * 把 AskUserQuestion 的 question + options 生成企微 button_interaction 模板卡片（主动推送版）。
 * 字段全部压进企微限制：title ≤26、sub_title_text ≤112、button.text ≤10；
 * 选项清单（含描述）放 horizontal_content_list（keyname ≤5、value ≤26、最多 6 条），
 * 不再把整段选项拼进 sub_title_text（之前可到 300 字带换行，企微直接拒收整张卡）。
 * @returns {{task_id:string, card:object}|null} 超过 6 个选项或没有选项时返回 null（调用方降级为文本）
 */
export function buildQuestionCard(text, opts, itemId) {
  const options = Array.isArray(opts) ? opts.filter(Boolean) : [];
  if (options.length === 0 || options.length > CARD_BUTTON_MAX) return null;
  const taskId = String(itemId || '').replace(/[^0-9A-Za-z_\-@]/g, '').slice(0, 128) || `q_${Date.now()}`;
  const question = String(text ?? '').trim();
  const buttons = options.map((o, i) => {
    const label = String(o.label ?? o.id ?? `选项${i + 1}`).trim();
    return { text: clipCardText(label, CARD_LIMITS.buttonText) || `选项${i + 1}`, style: 1, key: `${OPT_KEY_PREFIX}${i}` };
  });
  const title = clipCardText(question, CARD_LIMITS.title) || '请选择';
  const optionRows = options.map((o, i) => {
    const label = String(o.label ?? o.id ?? `选项${i + 1}`).trim();
    const desc = String(o.description ?? '').trim();
    return {
      keyname: clipCardText(`选项${i + 1}`, CARD_LIMITS.keyname),
      value: clipCardText(desc ? `${label}：${desc}` : label, CARD_LIMITS.value),
    };
  });
  return {
    task_id: taskId,
    card: {
      card_type: 'button_interaction',
      main_title: { title, desc: 'Orca 会话等待选择' },
      sub_title_text: clipCardText('点击按钮选择，或直接回复编号/文字。', CARD_LIMITS.subTitle),
      horizontal_content_list: optionRows,
      button_list: buttons,
      task_id: taskId,
    },
  };
}

/** button key → 选项下标；不是我们的 key 返回 -1。 */
export function optionIndexOfButtonKey(eventKey) {
  const s = String(eventKey ?? '');
  if (!s.startsWith(OPT_KEY_PREFIX)) return -1;
  const n = Number.parseInt(s.slice(OPT_KEY_PREFIX.length), 10);
  return Number.isInteger(n) && n >= 0 ? n : -1;
}

/** 点击卡片后的更新卡（aibot_respond_update_msg 用）：按钮变为已选灰态。
 *  taskId 来自点击事件 template_card_event.task_id（透传原值）——企微靠它定位要更新哪张卡，
 *  缺失会被判 invalid Request Parameter（实测）。与原卡 taskId 保持一致（发卡/更新卡同一 id），
 *  实测字段合法（仅 [0-9A-Za-z_\-@]），这里仍按协议规则清洗防御。 */
export function buildQuestionCardPicked(pickedLabel, question, taskId = '') {
  const label = String(pickedLabel ?? '').trim() || '已选择';
  const tid = String(taskId ?? '').trim().replace(/[^0-9A-Za-z_\-@]/g, '').slice(0, 128) || `q_${Date.now()}`;
  return {
    card_type: 'button_interaction',
    task_id: tid,
    main_title: { title: clipCardText(question, CARD_LIMITS.title) || '请选择', desc: 'Orca 会话等待选择' },
    sub_title_text: clipCardText(`✅ 已选择：${label}，已回传 Orca 会话继续处理。`, CARD_LIMITS.subTitle),
    button_list: [
      { text: clipCardText(label, CARD_LIMITS.buttonText) || '已选择', style: 1, key: 'picked' },
    ],
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// 卡片选择回投（template_card_event → Orca 会话）
// ---------------------------------------------------------------------------

/**
 * 只 send 不轮询：把一条文本投进已有 Orca 会话（卡片点击回投用）。
 * @returns {Promise<{ok:true, requestId:string}|{ok:false, error:string}>}
 */
export async function sendOrcaMessage(sessionId, text, bin = '', target = {}) {
  const run = makeRunner(bin || '');
  // 发送前记录 journal 基线序列：之后只有 sequence > 基线的 assistant 才算本轮回复
  const snap = await readProgressState(sessionId, 0).catch(() => null);
  const baselineSequence = snap && Number.isFinite(Number(snap.lastSequence)) ? Number(snap.lastSequence) : null;
  const sent = await run(['agent', 'send', `orca_session_id:${sessionId}`, '--text', String(text ?? ''), '--json'], { timeoutMs: 60_000 });
  if (!sent.ok) return { ok: false, error: sent.error || 'orca agent send 失败' };
  const requestId = sent.json?.result?.mutation?.requestId || '';
  if (!requestId) return { ok: false, error: 'Orca 未返回 requestId，无法跟踪该回合。' };
  // 如果会话正停在 AskUserQuestion 上，刚发的消息会排进 Orca 的 Queue；取消该问题卡让排队消息立刻派发
  const dismissed = await dismissQuestionPrompt(sessionId, target).catch(() => ({ ok: false }));
  // dismiss 的 cancel 会在 journal 记下 user-stop → Orca 把 Queue 标成 paused 不再派发；
  // 必须接着调 queuedMessagesResume（等价于界面点 Resume）把暂停抬起，选择消息才会真正送出去。
  // 没有 pending 问题时也尽力试一次：清掉上一轮残留的暂停（没有暂停时是安全空操作）。
  const resumed = await resumeQueuedMessages(sessionId, dismissed?.fence).catch(() => ({ ok: false }));
  return { ok: true, requestId, dismissed, resumed, baselineSequence };
}

/**
 * 在指定会话上等待新的 assistant 回复（卡片选择回投后用）。
 * 与 dispatchOrca 的收口逻辑一致：wait → pollAnswer；answer 可能是
 * 文本或 {__question} 结构（连续弹卡）。超时返回 ok + 提示文本。
 * @param {string} skipItemId 跳过这个 itemId 的 pending 卡片（刚被企微卡片点选过的那张，
 *                           DB 里 resolution 还没翻转，不跳过会立刻又发一张同内容的卡）
 */
export async function waitForAnswer(sessionId, { timeoutMs = 600_000, onProgress = () => {}, skipItemId = '', baselineSequence = null } = {}) {
  const run = makeRunner('');
  const deadline = Date.now() + Math.max(60_000, timeoutMs);
  const answer = await pollAnswer(run, sessionId, deadline, onProgress, readQuestionState, skipItemId, { baselineSequence });
  if (answer == null) {
    return {
      ok: true,
      answer: '⏱️ Orca 会话还在处理你的选择，稍后在 Orca 界面里查看完整回复。',
    };
  }
  return { ok: true, answer };
}
