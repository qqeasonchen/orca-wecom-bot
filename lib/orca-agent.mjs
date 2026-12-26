// Orca 托管会话派发器：企微消息走 Orca CLI 在 worktree 上开/续 chat 会话（Claude 或 Codex）。
//
//   orca agent launch --agent claude|codex --worktree <wt> --surface chat --prompt <text> --json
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
import { existsSync } from 'node:fs';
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

/** button_interaction 卡片按钮上限（企微协议硬限制）。 */
export const CARD_BUTTON_MAX = 6;

/** Orca 托管 chat 会话可用的 agent（orca agent launch --agent）。 */
export const ORCA_AGENT_KINDS = ['claude', 'codex'];

/** 归一化 orca 模式 agent 名称：未知/空回退 claude。 */
export function normalizeOrcaAgent(value) {
  const s = String(value ?? '').trim().toLowerCase();
  return ORCA_AGENT_KINDS.includes(s) ? s : 'claude';
}

/** 构造 orca agent launch 的参数数组（纯函数，便于自测；worktree 折叠多重反斜杠）。 */
export function buildOrcaLaunchArgs({ agent = 'claude', worktree = '', model = '', prompt = '' } = {}) {
  const args = ['agent', 'launch', '--agent', normalizeOrcaAgent(agent), '--surface', 'chat'];
  const wt = worktree ? String(worktree).replace(/\\{2,}/g, '\\').trim() : '';
  if (wt) args.push('--worktree', wt);
  if (model) args.push('--model', String(model));
  args.push('--prompt', String(prompt ?? ''), '--json');
  return args;
}

/** 每条投进 Orca 会话的消息都带这段桥接说明：引导 agent 用选项块（而不是 AskUserQuestion）。
 *  背景：Orca 只允许桌面端/移动端的人回答 AskUserQuestion，插件不能伪造回答；且提问 pending
 *  期间会话回合不结束，企微发回的选择只会排进 Orca Queue。改为让 agent 在回复末尾输出
 *  ```orca-wecom-ask``` 选项块：回合正常结束，插件解析出选项渲染企微卡片，点选结果作为
 *  普通新消息 send 进会话，立即派发（完全不触碰 Orca 内部 runtime）。 */
export const WECHAT_BRIDGE_NOTE = [
  '',
  '---',
  '（系统桥接提示：此消息来自企业微信。不要调用 AskUserQuestion——它需要人在 Orca 桌面端作答，',
  '企微端无法点选回传，还会阻塞会话队列。若需要对方做选择，请在回复末尾附一个选项块，',
  '插件会把它渲染成企微可点击卡片，并把点选结果作为下一条消息发回给你：',
  '```orca-wecom-ask',
  '{"question":"要问的问题","options":[{"label":"选项一","description":"简短说明"},{"label":"选项二"}]}',
  '```',
  'options 最多 6 个，question 尽量简短（不超过 26 字）。对方也可能直接回复文字，按正常消息处理即可。）',
].join('\n');

const ASK_BLOCK_RE = /```orca-wecom-ask[ \t]*\r?\n([\s\S]*?)```/;

/**
 * 解析 assistant 回复里的 ```orca-wecom-ask``` 选项块。
 * 返回 { text: 去掉选项块后的正文, ask: {question, options}|null }；
 * options 只保留 1~6 个带 label 的选项（超过企微卡片按钮上限或 JSON 非法时返回 null）。
 */
export function parseAskBlock(raw) {
  const s = String(raw ?? '');
  const m = s.match(ASK_BLOCK_RE);
  if (!m) return { text: s.trim(), ask: null };
  let ask = null;
  try {
    const obj = JSON.parse(m[1].trim());
    const question = String(obj?.question ?? '').trim();
    const opts = (Array.isArray(obj?.options) ? obj.options : [])
      .map((o) => (typeof o === 'string' ? { label: o } : o))
      .map((o) => ({ label: String(o?.label ?? o?.text ?? '').trim(), description: String(o?.description ?? '').trim() }))
      .filter((o) => o.label)
      .slice(0, CARD_BUTTON_MAX);
    if (question && opts.length) ask = { question, options: opts };
  } catch { /* 非法 JSON：当普通文本处理 */ }
  const text = s.replace(ASK_BLOCK_RE, '').trim();
  return { text, ask };
}

/** 把选项块包装成 pollAnswer 的结构化问题标记（main.mjs 优先渲染企微可点击卡片）。 */
function askQuestionMarker(parsed, sessionId, seqLabel) {
  return {
    __question: {
      text: parsed.ask.question,
      options: parsed.ask.options,
      itemId: `orca:ask:${String(sessionId).slice(0, 8)}:${seqLabel}`,
      sessionId,
    },
  };
}

/** Orca 内置 AskUserQuestion 处于 pending 时的提示文本（不可企微点选）：
 *  Orca 只允许桌面端/移动端的人回答，插件不能也不应伪造回答，只能提示用户去 Orca 界面作答。 */
function pendingAskUserQuestionText(q) {
  const text = String(q.text ?? '').trim() || '请选择';
  const opts = Array.isArray(q.options) ? q.options : [];
  const lines = opts.map((o, i) => {
    const label = String(o.label ?? o.id ?? `选项${i + 1}`).trim();
    const desc = String(o.description ?? '').trim();
    return desc ? `${i + 1}. ${label} —— ${desc}` : `${i + 1}. ${label}`;
  });
  return `❓ ${text}${lines.length ? `\n\n${lines.join('\n')}` : ''}\n\n`
    + '（这是 Orca 内置 AskUserQuestion 弹出的问题：Orca 只允许在桌面端/移动端作答，请在 Orca 界面里回答；企微端无法直接回传。）';
}

/**
 * 派发到 Orca 托管 chat 会话。
 * @param {object} opts
 * @param {string} opts.text            用户消息
 * @param {string} opts.chatKey         企微会话键（决定绑定哪个 Orca 会话）
 * @param {Map}    opts.sessions        chatKey → orcaSessionId（可持久化 Map；调用方负责写入）
 * @param {string} opts.worktree        worktree selector（如 id:<repo>::<path>）
 * @param {string} [opts.agent]         orca agent（'claude' | 'codex'，默认 claude；仅新建会话时生效）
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
  agent = 'claude',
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
    // 消息尾附桥接说明：让 agent 用选项块而不是 AskUserQuestion（详见 WECHAT_BRIDGE_NOTE）
    const sent = await run(['agent', 'send', `orca_session_id:${sessionId}`, '--text', String(text ?? '') + WECHAT_BRIDGE_NOTE, '--json'], { timeoutMs: 60_000 });
    if (!sent.ok) {
      // 会话可能被关闭/替换（fenced/replaced）：重建一个新会话并重投
      onProgress('Orca 会话失效，正在重建');
      sessionId = '';
      baselineSequence = null;
    } else {
      requestId = sent.json?.result?.mutation?.requestId || '';
    }
  }

  if (!sessionId) {
    const args = buildOrcaLaunchArgs({
      agent,
      worktree: wt,
      model,
      prompt: String(text ?? '') + WECHAT_BRIDGE_NOTE,
    });
    const launched = await run(args, { timeoutMs: 120_000 });
    if (!launched.ok) return { ok: false, error: `在 Orca 中启动会话失败：${launched.error}` };
    sessionId = launched.json?.result?.outcome?.sessionId || '';
    if (!sessionId) return { ok: false, error: `Orca 未返回会话 id：${JSON.stringify(launched.json).slice(0, 300)}` };
    created = true;
    sessions.set(chatKey, sessionId);
    // 新会话没有历史消息，基线为 0（任何新 assistant 都算本轮）
    if (baselineSequence == null) baselineSequence = 0;
  }

  // 2) 官方 wait 只用来捕 refused，放到后台跑、不阻塞轮询（保证选项块/卡片检测低延迟）。
  //    之前同步等 `wait --timeout 15`：只要回合没在 15s 内结束就会被白白挡住 15s 才开始
  //    检测卡片。现在立刻进入 pollAnswer，wait 若返回 refused 由 abort 回调通知轮询立即收口。
  let refusedError = '';
  if (requestId) {
    run(['agent', 'wait', requestId, '--timeout', '15', '--json'], { timeoutMs: 45_000 }).then((waited) => {
      if (waited.ok && waited.json?.result?.status === 'refused') refusedError = 'Orca 会话拒绝了该消息。';
    }).catch(() => {});
  }

  // 3) 轮询：journal 快照 + 基线判定本轮新回复（或选项块生成的卡片），直到收口或超时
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

/** 轮询读取会话，返回本轮回复文本 / 问题卡片标记；超时返回 null。
 *  自适应间隔：前 60s 每 600ms 一次（`orca agent read` 实测约 80ms，低频轮询也能控制卡片延迟
 *  ≤0.6s），之后退避到 1.5s/3s，长任务不空转刷 CLI。
 *  可点击问题卡片：assistant 文本末尾带 ```orca-wecom-ask``` 选项块时，解析为
 *  {__question:{text,options,itemId,sessionId}} 返回（main.mjs 渲染企微卡片，点选结果作为
 *  普通新消息 send 进会话 —— 不产生 pending question，因此不会卡进 Orca Queue）。
 *  Orca 内置 AskUserQuestion 处于 pending 时（只读 journal 检出）降级为文本提示：该问题
 *  只能由人在 Orca 桌面端/移动端回答，插件不会也不应伪造回答。
 *  hooks.abort(): 返回非空字符串时立即以 {__refused: 原因} 收口（用于后台 wait 捕获 refused）。
 *  hooks.baselineSequence: 发送前记录的 journal 基线序列。给了基线就走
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
  // 已回传过提示的 question itemId：同一张 pending 的 AskUserQuestion 只提示一次
  let lastPromptedItemId = '';
  while (Date.now() < deadline) {
    const aborted = typeof hooks?.abort === 'function' ? hooks.abort() : '';
    if (aborted) return { __refused: aborted };
    // 基线模式：直接看 journal 快照（问题状态 + turn 状态 + 基线后的新 assistant），
    // 不依赖 orca agent read（它没有 state 字段，会把上一轮旧回复当成本轮回复）。
    if (baseline != null) {
      const prog = await readProgress(sessionId, baseline).catch(() => null);
      if (prog) {
        const q = prog.question;
        if (q && q.pending && q.itemId && q.itemId !== lastPromptedItemId && q.itemId !== skipItemId) {
          lastPromptedItemId = q.itemId;
          return pendingAskUserQuestionText(q);
        }
        if (prog.turnState === 'running') {
          if (!notified) {
            onProgress('claude 正在 Orca 会话中处理…');
            notified = true;
          }
        } else if ((prog.turnState === 'completed' || prog.turnState === '')
          && prog.assistant && Number(prog.assistant.sequence) > baseline
          && String(prog.assistant.text || '').trim()) {
          const raw = String(prog.assistant.text);
          const parsed = parseAskBlock(raw);
          if (parsed.ask) return askQuestionMarker(parsed, sessionId, prog.assistant.sequence);
          return parsed.text || raw;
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
      // 1) pending 的 AskUserQuestion 检测（只读 journal）：Orca 只允许桌面/移动端的人回答，
      //    这里只发文本提示让用户去 Orca 界面作答，不渲染可点击卡片（点了也只会排队）。
      const q = await readQ(sessionId);
      if (q && q.pending && q.itemId && q.itemId !== lastPromptedItemId && q.itemId !== skipItemId) {
        lastPromptedItemId = q.itemId;
        return pendingAskUserQuestionText(q);
      }
      const lastAssistant = [...entries].reverse().find((e) => e.role === 'assistant' && e.text && e.text.trim());
      if (lastAssistant && state !== 'working') {
        const parsed = parseAskBlock(lastAssistant.text);
        if (parsed.ask) return askQuestionMarker(parsed, sessionId, Date.now());
        return parsed.text || lastAssistant.text;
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
  };
}

const QUESTION_SQL = "SELECT payload_json FROM journal_items WHERE session_id = ? AND kind = 'question' ORDER BY sequence DESC LIMIT 1";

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
 * 只读打开 Orca 会话库（agent-session-domain.db）。
 * 目录审核要求 strictly read-only：只允许 { readOnly: true }，没有任何读写模式回退。
 */
function openReadOnly(mod, dbPath) {
  return new mod.DatabaseSync(dbPath, { readOnly: true });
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
    db = openReadOnly(mod, dbPath);
    const rows = db.prepare(QUESTION_SQL).all(sessionId);
    if (!rows.length) return null;
    return parseQuestionRow(rows[0].payload_json);
  } catch {
    return undefined;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// spawn 兜底读库（node:sqlite 不可用时；兼容 Electron-as-node / Bun）
// 安全约束（目录审核要求）：
//   · 内联脚本是**静态字符串**：库路径 / sessionId / baseline 一律经 process.argv 传入，
//     绝不把运行时值拼进被求值的源码；
//   · 严格只读：只以 { readOnly: true } 打开 agent-session-domain.db，打开失败就返回 null，
//     没有读写模式回退；
//   · 只执行 SELECT。
// ---------------------------------------------------------------------------
export const QUESTION_SPAWN_SCRIPT = `
let DatabaseSync = null;
try { DatabaseSync = require('node:sqlite').DatabaseSync; }
catch (e) { try { DatabaseSync = require('bun:sqlite').DatabaseSync; } catch (e2) {} }
if (!DatabaseSync) { process.stdout.write('null'); process.exit(0); }
try {
  const dbPath = process.argv[1];
  const sid = process.argv[2];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let rows;
  try {
    rows = db.prepare("SELECT payload_json FROM journal_items WHERE session_id = ? AND kind = 'question' ORDER BY sequence DESC LIMIT 1").all(sid);
  } catch (e) { db.close(); process.stdout.write('null'); process.exit(0); }
  db.close();
  if (!rows.length) { process.stdout.write('null'); process.exit(0); }
  const p = JSON.parse(rows[0].payload_json || '{}');
  const body = p.body || {};
  const resolution = body.resolution || {};
  const state = resolution.state || 'pending';
  const q0 = (Array.isArray(body.questions) && body.questions[0]) || {};
  const options = (Array.isArray(q0.options) && q0.options.length) ? q0.options : (Array.isArray(body.options) ? body.options : []);
  process.stdout.write(JSON.stringify({
    pending: state === 'pending',
    text: String(body.question || q0.question || q0.prompt || '').trim(),
    options,
    itemId: String(p.itemId || p.item_id || '')
  }));
} catch (e) { process.stdout.write('null'); }
`;

export function readQuestionViaSpawn(dbPath, sessionId) {
  return new Promise((resolve) => {
    let child;
    const env = { ...process.env };
    // worker 跑在 Electron 里时 process.execPath 是 Orca 应用本体，必须带这个开关才按 Node 执行
    if (process.versions?.electron) env.ELECTRON_RUN_AS_NODE = '1';
    try {
      child = spawn(
        process.execPath,
        ['-e', QUESTION_SPAWN_SCRIPT, String(dbPath), String(sessionId)],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env },
      );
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
 * 选项与 resolution 只存在底层 journal 里 —— 这里只读地读 journal_items，不写库。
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
    db = openReadOnly(mod, dbPath);
    let question = null;
    try {
      const rows = db.prepare(QUESTION_SQL).all(sessionId);
      if (rows.length) question = parseQuestionRow(rows[0].payload_json);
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

export const PROGRESS_SPAWN_SCRIPT = `
let DatabaseSync = null;
try { DatabaseSync = require('node:sqlite').DatabaseSync; }
catch (e) { try { DatabaseSync = require('bun:sqlite').DatabaseSync; } catch (e2) {} }
if (!DatabaseSync) { process.stdout.write('null'); process.exit(0); }
try {
  const dbPath = process.argv[1];
  const sid = process.argv[2];
  const baseline = Number(process.argv[3]) || 0;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const out = { question: null, turnState: '', lastSequence: 0, assistant: null };
  try {
    const rows = db.prepare("SELECT payload_json FROM journal_items WHERE session_id = ? AND kind = 'question' ORDER BY sequence DESC LIMIT 1").all(sid);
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
        itemId: String(p.itemId || p.item_id || '')
      };
    }
  } catch (e) {}
  try {
    const row = db.prepare("SELECT COALESCE(MAX(sequence), 0) AS s FROM journal_items WHERE session_id = ?").get(sid);
    out.lastSequence = Number((row && row.s) || 0) || 0;
  } catch (e) {}
  try {
    const row = db.prepare("SELECT payload_json FROM journal_items WHERE session_id = ? AND kind = 'turn' ORDER BY sequence DESC LIMIT 1").get(sid);
    if (row) out.turnState = String(((JSON.parse(row.payload_json || '{}').body) || {}).state || '');
  } catch (e) {}
  try {
    const rows = db.prepare("SELECT sequence, payload_json FROM journal_items WHERE session_id = ? AND kind = 'message' AND sequence > ? ORDER BY sequence DESC LIMIT 30").all(sid, baseline);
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

export function readProgressViaSpawn(dbPath, sessionId, baseline) {
  return new Promise((resolve) => {
    let child;
    const env = { ...process.env };
    if (process.versions?.electron) env.ELECTRON_RUN_AS_NODE = '1';
    try {
      child = spawn(
        process.execPath,
        ['-e', PROGRESS_SPAWN_SCRIPT, String(dbPath), String(sessionId), String(Number(baseline) || 0)],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env },
      );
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
  out += `\n\n（可直接回复编号或选项文字；点选或回复后都会作为下一条消息交给 Orca 会话。）`;
  return out;
}

// ---------------------------------------------------------------------------
// 企微可点击问题卡片（template_card / button_interaction）
// ---------------------------------------------------------------------------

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
export async function sendOrcaMessage(sessionId, text, bin = '') {
  const run = makeRunner(bin || '');
  // 发送前记录 journal 基线序列：之后只有 sequence > 基线的 assistant 才算本轮回复
  const snap = await readProgressState(sessionId, 0).catch(() => null);
  const baselineSequence = snap && Number.isFinite(Number(snap.lastSequence)) ? Number(snap.lastSequence) : null;
  const sent = await run(['agent', 'send', `orca_session_id:${sessionId}`, '--text', String(text ?? ''), '--json'], { timeoutMs: 60_000 });
  if (!sent.ok) return { ok: false, error: sent.error || 'orca agent send 失败' };
  const requestId = sent.json?.result?.mutation?.requestId || '';
  if (!requestId) return { ok: false, error: 'Orca 未返回 requestId，无法跟踪该回合。' };
  return { ok: true, requestId, baselineSequence };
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
