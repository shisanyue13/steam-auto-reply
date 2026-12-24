// Steam 聊天自动回复 · Windows 自动启动辅助
//
// 目标：Steam 启动后，在后台自动运行注入器，不弹出控制台窗口。
// 这里使用 Windows 当前用户的“启动”文件夹放一个小 VBS 脚本：系统登录时启动一个
// 隐藏的 Node 进程；该进程等待 Steam 的 CEF 调试端口出现，然后开始注入。
//
// 这个模块不修改 Steam 的启动项、快捷方式或可执行文件。开启自动启动时，会按用户
// 在启动控制台中的明确选择创建 Steam 安装目录里的 .cef-enable-remote-debugging
// 标记（必要时通过 UAC），以便 Steam 正常启动时也开放调试端口；关闭时只清理本工具
// 创建的标记。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 8080;
const SETTINGS_VERSION = 1;

export const AUTO_START_FILE_NAME = 'SteamAutoReply.vbs';
export const AUTO_START_SETTINGS_FILE = 'settings.json';
export const AUTO_START_WATCHER_FILE = 'watcher.json';
export const STEAM_DEBUG_MARKER_FILE = '.cef-enable-remote-debugging';

function writeFileAtomic(targetPath, contents, encoding = 'utf8') {
  const dir = path.dirname(targetPath);
  const tempPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(tempPath, contents, encoding);
  try {
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch (cleanupError) {}
    throw error;
  }
}

export function isAutoStartSupported() {
  return process.platform === 'win32';
}

function defaultAppDataDir(env = process.env) {
  return env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
}

export function getAutoStartPaths(overrides = {}) {
  const env = overrides.env || process.env;
  const appData = defaultAppDataDir(env);
  const dataDir = overrides.dataDir || env.STEAM_AUTO_REPLY_DATA_DIR || path.join(appData, 'SteamAutoReply');
  const startupDir = overrides.startupDir || env.STEAM_AUTO_REPLY_STARTUP_DIR ||
    path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
  return {
    supported: isAutoStartSupported(),
    dataDir,
    startupDir,
    settingsFile: path.join(dataDir, AUTO_START_SETTINGS_FILE),
    watcherFile: path.join(dataDir, AUTO_START_WATCHER_FILE),
    startupFile: path.join(startupDir, AUTO_START_FILE_NAME),
    injectorFile: overrides.injectorFile || path.join(moduleDir, 'steam-client-inject.mjs'),
    nodeExe: overrides.nodeExe || process.execPath,
    manualLauncher: overrides.manualLauncher || path.join(moduleDir, '启动自动回复.cmd'),
  };
}

export function normalizeAutoStartSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const rawPort = Number(source.port);
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : DEFAULT_PORT;
  return {
    version: SETTINGS_VERSION,
    autoStartWithSteam: source.autoStartWithSteam === true,
    port,
    steamDebugMarkerManaged: source.steamDebugMarkerManaged === true,
    steamDebugMarkerPath: typeof source.steamDebugMarkerPath === 'string' ? source.steamDebugMarkerPath : '',
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : '',
  };
}

export function readAutoStartSettings(paths = getAutoStartPaths()) {
  try {
    const raw = fs.readFileSync(paths.settingsFile, 'utf8');
    return normalizeAutoStartSettings(JSON.parse(raw));
  } catch (error) {
    return normalizeAutoStartSettings({});
  }
}

export function writeAutoStartSettings(partial, paths = getAutoStartPaths()) {
  const current = readAutoStartSettings(paths);
  const next = normalizeAutoStartSettings({ ...current, ...partial, updatedAt: new Date().toISOString() });
  fs.mkdirSync(paths.dataDir, { recursive: true });
  writeFileAtomic(paths.settingsFile, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

function quoteWindowsArgument(value) {
  const text = String(value);
  if (!/[\s"]/u.test(text)) return text;
  // 适用于子进程命令行解析的引号转义：反斜杠后接引号时按规则双写。
  return `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

export function buildStartupVbs({
  nodeExe = process.execPath,
  injectorFile = path.join(moduleDir, 'steam-client-inject.mjs'),
  port = DEFAULT_PORT,
  autoStart = true,
} = {}) {
  const args = autoStart
    ? ['--auto-start', '--no-prompt', '--port', String(port)]
    : ['--port', String(port)];
  const commandLine = [nodeExe, injectorFile, ...args].map(quoteWindowsArgument).join(' ');
  const escaped = commandLine.replace(/"/g, '""');
  return [
    "' 由 Steam 聊天自动回复生成。",
    "' 此文件位于 Windows 当前用户的“启动”文件夹中，用于在系统登录后后台等待 Steam。",
    "Set shell = CreateObject(\"WScript.Shell\")",
    `shell.Run "${escaped}", 0, False`,
    '',
  ].join('\r\n');
}

export function startupEntryExists(paths = getAutoStartPaths()) {
  return fs.existsSync(paths.startupFile);
}

export function writeStartupEntry(paths = getAutoStartPaths(), port = DEFAULT_PORT) {
  if (!isAutoStartSupported()) {
    throw new Error('自动启动只支持 Windows。');
  }
  const content = buildStartupVbs({
    nodeExe: paths.nodeExe,
    injectorFile: paths.injectorFile,
    port,
    autoStart: true,
  });
  fs.mkdirSync(paths.startupDir, { recursive: true });
  // WSH 对 UTF-16 LE BOM 的脚本能正确处理中文路径（项目目录和用户名路径可能含中文）。
  writeFileAtomic(paths.startupFile, `\uFEFF${content}`, 'utf16le');
  return paths.startupFile;
}

export function removeStartupEntry(paths = getAutoStartPaths()) {
  try {
    fs.unlinkSync(paths.startupFile);
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

export function readWatcherLock(paths = getAutoStartPaths()) {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.watcherFile, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return raw;
  } catch (error) {
    return null;
  }
}

export function getWatcherState(paths = getAutoStartPaths()) {
  const lock = readWatcherLock(paths);
  const running = Boolean(lock && isPidAlive(Number(lock.pid)));
  return {
    running,
    pid: running ? Number(lock.pid) : null,
    startedAt: running && typeof lock.startedAt === 'string' ? lock.startedAt : '',
    port: running && Number.isInteger(Number(lock.port)) ? Number(lock.port) : null,
  };
}

export function acquireWatcherLock(paths = getAutoStartPaths(), port = DEFAULT_PORT) {
  const current = getWatcherState(paths);
  if (current.running && current.pid !== process.pid) {
    return { acquired: false, owner: current };
  }
  fs.mkdirSync(paths.dataDir, { recursive: true });
  writeFileAtomic(paths.watcherFile, `${JSON.stringify({
    pid: process.pid,
    port,
    startedAt: new Date().toISOString(),
  }, null, 2)}\n`, 'utf8');
  return { acquired: true, owner: { pid: process.pid, port } };
}

export function releaseWatcherLock(paths = getAutoStartPaths()) {
  try {
    const lock = readWatcherLock(paths);
    if (!lock || Number(lock.pid) !== process.pid) return false;
    fs.unlinkSync(paths.watcherFile);
    return true;
  } catch (error) {
    return false;
  }
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch (error) {
    return false;
  }
}

function isPermissionError(error) {
  return Boolean(error && ['EACCES', 'EPERM', 'EROFS'].includes(error.code));
}

function quotePowerShellSingle(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function runPowerShellElevated(innerScript, { timeoutMs = 180000 } = {}) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(innerScript, 'utf16le').toString('base64');
    const outer = [
      "$ErrorActionPreference = 'Stop'",
      `$p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList @('-NoProfile','-NonInteractive','-WindowStyle','Hidden','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}')`,
      'exit $p.ExitCode',
    ].join('; ');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', outer], {
      stdio: 'ignore',
      windowsHide: true,
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch (error) {}
      reject(new Error('等待管理员权限超时'));
    }, timeoutMs);
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    child.once('error', (error) => finish(error));
    child.once('close', (code) => {
      if (code === 0) finish(null);
      else finish(new Error(`管理员权限操作未完成（PowerShell 退出码 ${code}）`));
    });
  });
}

export function getSteamDebugMarkerPath(steamExe) {
  if (typeof steamExe !== 'string' || !steamExe.trim()) return '';
  return path.join(path.dirname(steamExe), STEAM_DEBUG_MARKER_FILE);
}

export function getSteamDebugMarkerState(steamExe, markerPath = '') {
  const resolvedPath = markerPath || getSteamDebugMarkerPath(steamExe);
  return {
    markerPath: resolvedPath,
    exists: Boolean(resolvedPath) && isFile(resolvedPath),
  };
}

// 让 Steam 正常启动时也开放 CEF 调试端口。直接写入失败时（例如 Program Files 需要
// 管理员权限），如果允许，就通过 UAC 提示用管理员 PowerShell 创建空标记文件。
// 不修改 Steam 的启动项、快捷方式或可执行文件；只增加这个官方保留名的标记文件。
export async function ensureSteamDebugMarker(steamExe, {
  allowElevation = false,
  onBeforeElevation = null,
  markerPath = '',
} = {}) {
  const targetPath = markerPath || getSteamDebugMarkerPath(steamExe);
  if (!targetPath) {
    return { ok: false, markerPath: '', created: false, existed: false, reason: '找不到 Steam 安装位置' };
  }
  if (isFile(targetPath)) {
    return { ok: true, markerPath: targetPath, created: false, existed: true, elevated: false };
  }

  try {
    fs.writeFileSync(targetPath, '');
    return { ok: true, markerPath: targetPath, created: true, existed: false, elevated: false };
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return {
        ok: false,
        markerPath: targetPath,
        created: false,
        existed: false,
        needsElevation: false,
        reason: `Steam 安装目录不存在：${path.dirname(targetPath)}`,
      };
    }
    if (!isPermissionError(error) || !allowElevation || process.platform !== 'win32') {
      return {
        ok: false,
        markerPath: targetPath,
        created: false,
        existed: false,
        needsElevation: isPermissionError(error),
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  if (onBeforeElevation) await onBeforeElevation(targetPath);
  const innerScript = [
    "$ErrorActionPreference = 'Stop'",
    `$path = ${quotePowerShellSingle(targetPath)}`,
    '$parent = Split-Path -Parent $path',
    "if (-not (Test-Path -LiteralPath $parent)) { throw 'Steam directory not found' }",
    "if (-not (Test-Path -LiteralPath $path)) { New-Item -ItemType File -Path $path -Force | Out-Null }",
  ].join('; ');
  try {
    await runPowerShellElevated(innerScript);
  } catch (error) {
    return {
      ok: false,
      markerPath: targetPath,
      created: false,
      existed: false,
      needsElevation: true,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (isFile(targetPath)) {
    return { ok: true, markerPath: targetPath, created: true, existed: false, elevated: true };
  }
  return {
    ok: false,
    markerPath: targetPath,
    created: false,
    existed: false,
    needsElevation: true,
    reason: 'UAC 授权后仍未创建成功',
  };
}

export async function removeSteamDebugMarker(steamExe, {
  allowElevation = false,
  onBeforeElevation = null,
  markerPath = '',
} = {}) {
  const targetPath = markerPath || getSteamDebugMarkerPath(steamExe);
  if (!targetPath) {
    return { ok: false, markerPath: '', removed: false, missing: true, reason: '找不到 Steam 调试标记路径' };
  }
  if (!isFile(targetPath)) {
    return { ok: true, markerPath: targetPath, removed: false, missing: true };
  }

  try {
    fs.unlinkSync(targetPath);
    return { ok: true, markerPath: targetPath, removed: true, missing: false };
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { ok: true, markerPath: targetPath, removed: false, missing: true };
    }
    if (!isPermissionError(error) || !allowElevation || process.platform !== 'win32') {
      return {
        ok: false,
        markerPath: targetPath,
        removed: false,
        missing: false,
        needsElevation: isPermissionError(error),
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  if (onBeforeElevation) await onBeforeElevation(targetPath);
  const innerScript = [
    "$ErrorActionPreference = 'Stop'",
    `$path = ${quotePowerShellSingle(targetPath)}`,
    "if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }",
  ].join('; ');
  try {
    await runPowerShellElevated(innerScript);
  } catch (error) {
    return {
      ok: false,
      markerPath: targetPath,
      removed: false,
      missing: false,
      needsElevation: true,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (!isFile(targetPath)) {
    return { ok: true, markerPath: targetPath, removed: true, missing: false, elevated: true };
  }
  return {
    ok: false,
    markerPath: targetPath,
    removed: false,
    missing: false,
    needsElevation: true,
    reason: 'UAC 授权后仍未移除成功',
  };
}

export async function startWatcherHidden(paths = getAutoStartPaths()) {
  if (process.env.STEAM_AUTO_REPLY_TEST_SKIP_WATCHER === '1') {
    return { launched: false, skipped: true };
  }
  if (!startupEntryExists(paths)) {
    throw new Error('后台自动运行入口不存在，请先在控制台中开启自动启动。');
  }
  return await new Promise((resolve, reject) => {
    const child = spawn('wscript.exe', ['//B', paths.startupFile], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    let settled = false;
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve({ launched: true, pid: child.pid });
    });
  });
}
