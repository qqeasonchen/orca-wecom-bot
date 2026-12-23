// 解析 orca CLI 可执行文件路径（跨机器、跨安装形态）。
// 优先级：环境变量 ORCA_CLI_BIN > process.execPath 推导 > %LOCALAPPDATA% 默认安装路径。
import { existsSync } from 'node:fs';
import path from 'node:path';

let cached = '';

export function resolveOrcaBin() {
  if (cached) return cached;

  const candidates = [];

  // 1) 显式环境变量
  if (process.env.ORCA_CLI_BIN) candidates.push(process.env.ORCA_CLI_BIN);

  // 2) 从当前进程可执行文件推导（worker 跑在 Orca/Electron 宿主里）：
  //    ...\Orca\Orca.exe → ...\Orca\resources\bin\orca.exe
  //    ...\daemon-host-profiles\<x>\<ver>\build-<n>\Orca.exe → 同级 resources\bin\orca.exe
  try {
    const exeDir = path.dirname(process.execPath);
    candidates.push(path.join(exeDir, 'resources', 'bin', 'orca.exe'));
    candidates.push(path.join(exeDir, '..', 'resources', 'bin', 'orca.exe'));
  } catch { /* ignore */ }

  // 3) 默认安装路径（用 LOCALAPPDATA，不硬编码用户名）
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'));
  }

  for (const c of candidates) {
    try {
      if (c && existsSync(c)) { cached = c; return cached; }
    } catch { /* ignore */ }
  }
  return '';
}

/** 诊断用：列出全部候选路径及是否存在（不缓存，供日志输出）。 */
export function orcaBinCandidates() {
  const rows = [];
  const push = (src, p) => {
    let ok = false;
    try { ok = !!p && existsSync(p); } catch { /* ignore */ }
    rows.push({ source: src, path: p || '(空)', exists: ok });
  };
  push('env:ORCA_CLI_BIN', process.env.ORCA_CLI_BIN);
  try {
    const exeDir = path.dirname(process.execPath);
    push('execPath:resources/bin', path.join(exeDir, 'resources', 'bin', 'orca.exe'));
    push('execPath:../resources/bin', path.join(exeDir, '..', 'resources', 'bin', 'orca.exe'));
  } catch { /* ignore */ }
  if (process.env.LOCALAPPDATA) {
    push('localappdata:Programs/Orca', path.join(process.env.LOCALAPPDATA, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'));
  }
  return rows;
}

/**
 * 构造 spawn orca CLI 的环境变量。
 * 插件宿主进程的环境可能被裁剪（实测缺 APPDATA），CLI 需要它定位
 * %APPDATA%\orca\daemon\ 下的 daemon token/元数据，缺了会报
 * runtime_unavailable: "APPDATA is not set..."。
 * APPDATA 缺失时从 USERPROFILE 推导兜底（Windows 标准布局）。
 */
export function buildOrcaEnv() {
  const env = { ...process.env };
  if (!env.APPDATA && env.USERPROFILE) {
    env.APPDATA = path.join(env.USERPROFILE, 'AppData', 'Roaming');
  }
  return env;
}
