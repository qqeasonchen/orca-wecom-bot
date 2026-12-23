// 解析 orca CLI 可执行文件路径（跨机器、跨安装形态、跨平台）。
// 优先级：环境变量 ORCA_CLI_BIN / ORCA_CLI_COMMAND > 宿主注入的 ORCA_CLI_BIN_DIR
//        > process.execPath 推导 > 平台默认安装路径 > PATH 里的 orca。
import { existsSync } from 'node:fs';
import path from 'node:path';

let cached = '';

const IS_WIN = process.platform === 'win32';
/** 平台可执行文件名：Windows 是 orca.exe，macOS/Linux 是 orca。 */
const BIN_NAME = IS_WIN ? 'orca.exe' : 'orca';

/** 把可执行文件目录 / 启动器路径展开成候选列表（诊断与解析共用）。 */
export function orcaBinCandidates() {
  const rows = [];
  const seen = new Set();
  const push = (source, p) => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    let exists = false;
    try { exists = existsSync(p); } catch { /* ignore */ }
    rows.push({ source, path: p, exists });
  };

  // 1) 显式环境变量（用户覆盖 / Orca 宿主注入）
  push('env:ORCA_CLI_BIN', process.env.ORCA_CLI_BIN);
  push('env:ORCA_CLI_COMMAND', process.env.ORCA_CLI_COMMAND);
  if (process.env.ORCA_CLI_BIN_DIR) {
    push('env:ORCA_CLI_BIN_DIR', path.join(process.env.ORCA_CLI_BIN_DIR, BIN_NAME));
  }

  // 2) 从当前进程可执行文件推导（worker 跑在 Orca 宿主 / 随包 Node 运行时里）：
  //    Windows: ...\Orca\Orca.exe → ...\Orca\resources\bin\orca.exe
  //    macOS:   /Applications/Orca.app/Contents/MacOS/Orca
  //             → /Applications/Orca.app/Contents/Resources/bin/orca
  //             （也可能是 .../Contents/Frameworks/Orca Helper.app/Contents/MacOS/...）
  try {
    const exeDir = path.dirname(process.execPath);
    push('execPath:resources/bin', path.join(exeDir, 'resources', 'bin', BIN_NAME));
    push('execPath:Resources/bin', path.join(exeDir, 'Resources', 'bin', BIN_NAME));
    push('execPath:../resources/bin', path.join(exeDir, '..', 'resources', 'bin', BIN_NAME));
    push('execPath:../Resources/bin', path.join(exeDir, '..', 'Resources', 'bin', BIN_NAME));
    // Electron helper 布局：Contents/Frameworks/Orca Helper.app/Contents/MacOS → Contents/Resources/bin
    push('execPath:app/Contents/Resources/bin', path.join(exeDir, '..', '..', '..', '..', 'Resources', 'bin', BIN_NAME));
  } catch { /* ignore */ }

  // 3) 平台默认安装路径
  if (IS_WIN) {
    if (process.env.LOCALAPPDATA) {
      push('localappdata:Programs/Orca', path.join(process.env.LOCALAPPDATA, 'Programs', 'Orca', 'resources', 'bin', BIN_NAME));
    }
  } else if (process.platform === 'darwin') {
    push('default:/Applications/Orca.app', '/Applications/Orca.app/Contents/Resources/bin/orca');
    if (process.env.HOME) {
      push('home:Applications/Orca.app', path.join(process.env.HOME, 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'));
    }
  } else {
    push('default:/opt/orca', '/opt/orca/bin/orca');
    push('default:/usr/local/bin', '/usr/local/bin/orca');
  }

  // 4) PATH 查找（用户装过命令行启动器 / 手工软链）
  if (process.env.PATH) {
    for (const dir of String(process.env.PATH).split(path.delimiter)) {
      if (dir) push('PATH', path.join(dir, BIN_NAME));
    }
  }

  return rows;
}

export function resolveOrcaBin() {
  if (cached) return cached;
  for (const row of orcaBinCandidates()) {
    if (row.exists) { cached = row.path; return cached; }
  }
  return '';
}

/** 供自测用：清空缓存。 */
export function resetOrcaBinCache() {
  cached = '';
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
