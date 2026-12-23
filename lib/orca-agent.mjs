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
}) {
  const run = makeRunner(bin || '');
  const deadline = Date.now() + Math.max(60_000, timeoutMs);
  // 折叠多重反斜杠（PowerShell/JSON 转义常见失误 G:\\work → G:\work）
  const wt = worktree ? String(worktree).replace(/\\{2,}/g, '\\').trim() : '';

  // 1) 已有会话 → send；没有 → launch（prompt 随 launch 投递）
  let sessionId = sessions.get(chatKey) || '';
  let created = false;
  let requestId = '';

  if (sessionId) {
    onProgress('消息已转发到 Orca 会话');
    const sent = await run(['agent', 'send', `orca_session_id:${sessionId}`, '--text', String(text ?? ''), '--json'], { timeoutMs: 60_000 });
    if (!sent.ok) {
      // 会话可能被关闭/替换（fenced/replaced）：重建一个新会话并重投
      onProgress('Orca 会话失效，正在重建');
      sessionId = '';
    } else {
      requestId = sent.json?.result?.mutation?.requestId || '';
    }
  }

  if (!sessionId) {
    const args = ['agent', 'launch', '--agent', 'claude', '--surface', 'chat'];
    if (wt) args.push('--worktree', wt);
    if (model) args.push('--model', String(model));
    args.push('--prompt', String(text ?? ''), '--json');
    const launched = await run(args, { timeoutMs: 120_000 });
    if (!launched.ok) return { ok: false, error: `在 Orca 中启动会话失败：${launched.error}` };
    sessionId = launched.json?.result?.outcome?.sessionId || '';
    if (!sessionId) return { ok: false, error: `Orca 未返回会话 id：${JSON.stringify(launched.json).slice(0, 300)}` };
    created = true;
    sessions.set(chatKey, sessionId);
  }

  // 2) send 过的消息用官方 wait 收口；launch 的话回合已开始，直接进入轮询
  if (requestId) {
    const waitSec = Math.min(600, Math.max(30, Math.ceil((deadline - Date.now()) / 1000)));
    const waited = await run(['agent', 'wait', requestId, '--timeout', String(waitSec), '--json'], { timeoutMs: waitSec * 1000 + 30_000 });
    if (waited.ok && waited.json?.result?.status === 'refused') {
      return { ok: false, error: 'Orca 会话拒绝了该消息。' };
    }
    // done / timed_out / shared / unproven 都继续走 read 尽力取回复
  }

  // 3) 轮询 read：直到 state=done 且最后一条 assistant 出现，或超时
  const answer = await pollAnswer(run, sessionId, deadline, onProgress);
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
 *  自适应间隔：前 30s 每 1.5s 一次（多数短回复在此完成，读端延迟≈1.5s），
 *  之后逐步退避到 3s/5s，长任务不空转刷 CLI。每次 read 本身约 3s（Electron 冷启动）。 */
async function pollAnswer(run, sessionId, deadline, onProgress) {
  let lastState = '';
  let notified = false;
  const started = Date.now();
  const intervalFor = () => {
    const elapsed = Date.now() - started;
    if (elapsed < 30_000) return 1_500;
    if (elapsed < 120_000) return 3_000;
    return 5_000;
  };
  while (Date.now() < deadline) {
    const read = await run(['agent', 'read', `orca_session_id:${sessionId}`, '--limit', '6', '--json'], { timeoutMs: 60_000 });
    if (read.ok) {
      const entries = read.json?.result?.entries ?? [];
      const state = read.json?.result?.state || '';
      lastState = state;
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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
