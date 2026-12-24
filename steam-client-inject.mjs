#!/usr/bin/env node
// Steam 聊天自动回复 · 客户端注入器
// 通过 CEF 远程调试端口，把 steam-auto-reply.user.js 注入到 Steam 客户端的聊天窗口。
// 需要 Node.js 22+，不依赖任何 npm 包。

import { readFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import readline from 'node:readline/promises';
import {
  acquireWatcherLock,
  ensureSteamDebugMarker,
  getAutoStartPaths,
  getSteamDebugMarkerState,
  getWatcherState,
  isAutoStartSupported,
  readAutoStartSettings,
  releaseWatcherLock,
  removeStartupEntry,
  removeSteamDebugMarker,
  startWatcherHidden,
  startupEntryExists,
  writeAutoStartSettings,
  writeStartupEntry,
} from './steam-auto-start.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORE_PATH = path.join(__dirname, 'steam-auto-reply.user.js');
const VERSION = '1.4.8';

function parseArgs(argv) {
  const options = {
    port: 8080,
    noPrompt: false,
    once: false,
    includeOverlay: false,
    autoStart: false,
    menu: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--port') {
      const value = argv[index + 1];
      index += 1;
      options.port = Number(value);
    } else if (arg === '--no-prompt') {
      options.noPrompt = true;
    } else if (arg === '--once') {
      options.once = true;
    } else if (arg === '--include-overlay') {
      options.includeOverlay = true;
    } else if (arg === '--auto-start') {
      options.autoStart = true;
    } else if (arg === '--menu') {
      options.menu = true;
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else {
      console.error(`未知参数：${arg}`);
      printUsage();
      process.exit(2);
    }
  }
  if (!Number.isInteger(options.port) || options.port <= 0 || options.port > 65535) {
    console.error('端口号必须是 1 到 65535 之间的整数。');
    process.exit(2);
  }
  return options;
}

function printUsage() {
  console.log(`用法：node steam-client-inject.mjs [选项]

选项：
  --port <端口>      Steam CEF 调试端口（默认 8080，也可用环境变量 STEAM_CDP_PORT）
  --no-prompt       调试端口未开启时不询问是否重启 Steam，并跳过启动控制台菜单
  --once            只扫描注入一次，然后退出
  --include-overlay 也注入游戏内 Steam 悬浮界面的聊天窗口（默认跳过，避免同一好友被两个窗口重复回复）
  --menu            即使不是交互终端也显示启动控制台菜单（主要供测试使用）
  --auto-start      内部模式：后台等待 Steam 并注入，不显示菜单、不自动启动 Steam
  --help            显示帮助

首次使用如果 Steam 没有以调试模式启动，脚本会询问是否关闭并重新启动 Steam。
请先退出游戏；重启 Steam 会中断正在进行的下载（之后会自动恢复）。

在控制台菜单里可以把「Steam 启动后自动运行本工具」打开或关闭。
开启时工具会自动配置 Steam 调试端口（写入 Steam 目录的 .cef-enable-remote-debugging 标记，
必要时会弹出管理员权限提示），并写入 Windows 启动项；关闭时会移除本工具创建的这些配置。`);
}

const options = parseArgs(process.argv.slice(2));

if (!process.versions?.node) {
  console.error('请在 Node.js 中运行此文件。');
  process.exit(1);
}
const nodeMajor = Number(process.versions.node.split('.')[0]);
if (nodeMajor < 22) {
  console.error(`需要 Node.js 22 或更高版本（当前：${process.version}）。`);
  process.exit(1);
}
if (typeof fetch !== 'function' || typeof WebSocket !== 'function') {
  console.error('当前 Node.js 缺少内置的 fetch 或 WebSocket，请升级到 Node.js 22 或更高版本。');
  process.exit(1);
}

let CORE_SOURCE;
try {
  CORE_SOURCE = readFileSync(CORE_PATH, 'utf8');
} catch (error) {
  console.error(`读取核心脚本失败：${CORE_PATH}\n${error instanceof Error ? error.message : error}`);
  process.exit(1);
}

const CORE_VERSION = (CORE_SOURCE.match(/@version\s+([^\s]+)/) || [])[1] || '';
const CDP_BASE = `http://127.0.0.1:${options.port}`;
const INJECT_EXPRESSION = `${CORE_SOURCE}\n//# sourceURL=steam-auto-reply.user.js`;
const PROBE_EXPRESSION = `(() => {
  try {
    const host = location.hostname || '';
    const windowName = window.name || '';
    const overlayMatch = windowName.match(/_uid(\\d+)$/);
    const isOverlayWindow = Boolean(overlayMatch && overlayMatch[1] !== '0');
    const allowOverlay = ${JSON.stringify(options.includeOverlay)};
    const steamLike = host === 'steamloopback.host' ||
      host === 'steamcommunity.com' ||
      typeof window.SteamClient !== 'undefined' ||
      /^chat_/.test(windowName);
    const api = window.__SteamAutoReply;
    return {
      installed: Boolean(api && api.installed),
      version: api && typeof api.version === 'string' ? api.version : null,
      chat: steamLike && !(isOverlayWindow && !allowOverlay) && Boolean(document.querySelector('.chatHistory')),
      overlay: isOverlayWindow,
      windowName,
      title: document.title || '',
      href: location.href,
    };
  } catch (error) {
    return { installed: false, version: null, chat: false, overlay: false, windowName: '', title: '', error: String(error) };
  }
})()`;
const VERIFY_EXPRESSION = `(() => {
  try {
    const api = window.__SteamAutoReply;
    return {
      installed: Boolean(api && api.installed),
      version: api && typeof api.version === 'string' ? api.version : null,
      host: Boolean(document.querySelector('#steam-auto-reply-root')),
      title: document.title || '',
    };
  } catch (error) {
    return { installed: false, version: null, host: false, title: '', error: String(error) };
  }
})()`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(message) {
  console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${message}`);
}

function logError(message) {
  console.error(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${message}`);
}

async function httpJson(url, timeoutMs = 2500) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function probeCdpPort() {
  try {
    const versionInfo = await httpJson(`${CDP_BASE}/json/version`, 2000);
    const agent = `${versionInfo?.['User-Agent'] || ''} ${versionInfo?.Browser || ''}`;
    return {
      reachable: true,
      isSteam: /Valve Steam Client/i.test(agent),
      info: versionInfo,
    };
  } catch (error) {
    return { reachable: false, isSteam: false, error };
  }
}

async function getTargets() {
  const targets = await httpJson(`${CDP_BASE}/json/list`, 2500);
  return Array.isArray(targets) ? targets : [];
}

class CdpConnection {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect(timeoutMs = 5000) {
    const ws = new WebSocket(this.url);
    this.ws = ws;

    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => finish(new Error('WebSocket 连接超时')), timeoutMs);
      ws.addEventListener('open', () => finish(null), { once: true });
      ws.addEventListener('error', () => finish(new Error('WebSocket 连接失败')), { once: true });
    });

    ws.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch (error) {
        return;
      }
      if (!message.id || !this.pending.has(message.id)) return;
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message || 'CDP 返回错误'));
      else pending.resolve(message.result);
    });

    ws.addEventListener('close', () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('CDP 连接已关闭'));
      }
      this.pending.clear();
    });
  }

  send(method, params = {}, timeoutMs = 5000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP 尚未连接'));
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, { returnByValue = true, awaitPromise = true, timeoutMs = 5000 } = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue,
      awaitPromise,
      userGesture: false,
    }, timeoutMs);
    if (result?.exceptionDetails) {
      const details = result.exceptionDetails;
      throw new Error(details.exception?.description || details.text || '页面执行异常');
    }
    if (returnByValue) return result?.result?.value;
    return result?.result;
  }

  close() {
    try {
      this.ws?.close();
    } catch (error) {
      // 忽略关闭错误。
    }
  }
}

function probeIntervalFor(cache) {
  if (!cache) return 0;
  if (cache.chat) {
    return cache.installed ? 8000 : 1500;
  }
  // 新窗口刚开始加载时多试几次，之后把它当作普通非聊天窗口低频检查。
  return (cache.attempts || 0) < 4 ? 2500 : 15000;
}

function readRegistrySteamPath() {
  if (process.platform !== 'win32') return null;
  const keys = [
    'HKCU\\Software\\Valve\\Steam',
    'HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam',
    'HKLM\\SOFTWARE\\Valve\\Steam',
  ];
  for (const key of keys) {
    try {
      const output = execFileSync('reg', ['query', key, '/v', 'SteamPath'], {
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
      });
      const matched = output.match(/SteamPath\s+REG_SZ\s+(.+)/i);
      if (matched?.[1]) return matched[1].trim();
    } catch (error) {
      // 尝试下一个注册表位置。
    }
  }
  return null;
}

function resolveSteamExe(candidate) {
  if (!candidate) return null;
  try {
    const cleaned = path.resolve(candidate.trim());
    if (existsSync(cleaned)) {
      if (statSync(cleaned).isDirectory()) {
        const exe = path.join(cleaned, 'steam.exe');
        return existsSync(exe) ? exe : null;
      }
      return cleaned;
    }
  } catch (error) {
    return null;
  }
  return null;
}

function findSteamExe() {
  const candidates = [];
  if (process.env.STEAM_PATH) candidates.push(process.env.STEAM_PATH);
  const registryPath = readRegistrySteamPath();
  if (registryPath) candidates.push(registryPath);
  if (process.platform === 'win32') {
    candidates.push('C:\\Program Files (x86)\\Steam');
    candidates.push('C:\\Program Files\\Steam');
  }
  for (const candidate of candidates) {
    const resolved = resolveSteamExe(candidate);
    if (resolved) return resolved;
  }
  return null;
}

function isSteamRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const output = execFileSync('tasklist', ['/FI', 'IMAGENAME eq steam.exe', '/NH', '/FO', 'CSV'], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    return /"steam\.exe"/i.test(output);
  } catch (error) {
    return false;
  }
}

async function waitUntil(check, timeoutMs, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(intervalMs);
  }
  return false;
}

async function askYesNo(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(question)).trim().toLowerCase();
    return answer === 'y' || answer === 'yes' || answer === '1' || answer === '是';
  } finally {
    rl.close();
  }
}

function printDebugInstructions(steamExe) {
  logError('Steam 当前没有开放调试端口。');
  if (steamExe) {
    logError(`请退出 Steam 后，用下面的命令启动（或把参数加到 Steam 快捷方式的「目标」末尾）：`);
    logError(`  "${steamExe}" -cef-enable-debugging`);
  } else {
    logError('请退出 Steam 后，以 -cef-enable-debugging 参数重新启动 Steam。');
  }
  logError('然后再运行本脚本。');
}

async function ensureDebugMode() {
  let probe = await probeCdpPort();
  if (probe.reachable) {
    if (!probe.isSteam) {
      log(`提示：端口 ${options.port} 上的调试服务看起来不是 Steam，将仍尝试在其中查找聊天窗口。`);
    } else {
      log(`已检测到 Steam 调试端口 ${options.port}。`);
    }
    return true;
  }

  // 刚启动的 Steam 可能需要一点时间才开放端口，先多等几秒再判断是否要重启。
  const warming = await waitUntil(async () => (await probeCdpPort()).reachable, 8000, 1000);
  if (warming) return true;

  if (process.platform !== 'win32') {
    printDebugInstructions(null);
    return false;
  }

  const steamExe = findSteamExe();
  if (!steamExe) {
    logError('找不到 Steam 的安装位置。请设置环境变量 STEAM_PATH 指向 steam.exe 或 Steam 目录后重试。');
    return false;
  }

  const running = isSteamRunning();
  if (running) {
    if (options.noPrompt || !process.stdin.isTTY) {
      printDebugInstructions(steamExe);
      return false;
    }
    logError('检测到 Steam 正在运行，但没有开启调试端口。');
    logError('重启 Steam 会关闭当前 Steam 客户端，请确认没有正在运行的游戏。');
    const answer = await askYesNo('现在关闭并以调试模式重新启动 Steam 吗？[y/N] ');
    if (!answer) {
      printDebugInstructions(steamExe);
      return false;
    }
    log('正在关闭 Steam...');
    try {
      spawn(steamExe, ['-shutdown'], { stdio: 'ignore', windowsHide: true });
    } catch (error) {
      logError(`调用 Steam 关闭失败：${error instanceof Error ? error.message : error}`);
      return false;
    }
    const stopped = await waitUntil(async () => !isSteamRunning(), 45000, 700);
    if (!stopped) {
      logError('Steam 在 45 秒内没有退出。请先手动退出 Steam，再运行「启动自动回复.cmd」。');
      return false;
    }
  }

  log('正在以调试模式启动 Steam...');
  try {
    const child = spawn(steamExe, ['-cef-enable-debugging'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
  } catch (error) {
    logError(`启动 Steam 失败：${error instanceof Error ? error.message : error}`);
    return false;
  }

  log('等待 Steam 启动并开放调试端口（最多 180 秒）。如果弹出登录界面，请先完成登录。');
  let lastNoticeAt = 0;
  const ready = await waitUntil(async () => {
    const result = await probeCdpPort();
    if (result.reachable) {
      if (!result.isSteam) {
        logError(`端口 ${options.port} 已被其他调试服务占用，请关闭它或使用 --port 指定 Steam 的端口。`);
      }
      return true;
    }
    if (Date.now() - lastNoticeAt > 15000) {
      lastNoticeAt = Date.now();
      log('仍在等待 Steam 启动...');
    }
    return false;
  }, 180000, 1500);

  if (!ready) {
    logError('等待 Steam 调试端口超时。请确认 Steam 已正常登录，然后重新运行本脚本。');
    return false;
  }

  log('Steam 调试端口已就绪。');
  return true;
}

const targetCache = new Map();
const staleVersionTargets = new Set();

async function scanTargetsOnce() {
  let targets;
  try {
    targets = await getTargets();
  } catch (error) {
    throw new Error(`无法访问 Steam 调试端口 ${options.port}：${error instanceof Error ? error.message : error}`);
  }

  const now = Date.now();
  const liveIds = new Set();

  // 不再依赖 createflags 等会变化的 URL 规律：每个 page 目标都会探测，
  // 只是对明显不是聊天窗口的页面用较低的频率复查。
  for (const target of targets) {
    if (!target || target.type !== 'page' || !target.webSocketDebuggerUrl || !target.url) continue;
    liveIds.add(target.id);

    const cached = targetCache.get(target.id);
    const sameUrl = Boolean(cached && cached.url === target.url);
    const interval = sameUrl ? probeIntervalFor(cached) : 0;
    if (sameUrl && now - cached.checkedAt < interval) continue;

    const attemptsBase = sameUrl && cached && !cached.chat ? (cached.attempts || 0) : 0;
    let connection = null;

    try {
      connection = new CdpConnection(target.webSocketDebuggerUrl);
      await connection.connect(5000);
      const probe = await connection.evaluate(PROBE_EXPRESSION, { timeoutMs: 5000 });

      if (!probe?.chat) {
        targetCache.set(target.id, {
          url: target.url,
          checkedAt: now,
          installed: Boolean(probe?.installed),
          chat: false,
          attempts: attemptsBase + 1,
          title: probe?.title || target.title || '',
        });
        continue;
      }

      if (probe.installed) {
        if (CORE_VERSION && probe.version !== CORE_VERSION && !staleVersionTargets.has(target.id)) {
          staleVersionTargets.add(target.id);
          logError(`聊天窗口「${probe.title || target.title || '未命名'}」仍是旧版 ${probe.version || '未知版本'}，当前版本是 ${CORE_VERSION}。`);
          logError('请在 Steam 中关闭并重新打开这个聊天窗口（或重启 Steam），再重新运行启动脚本，旧版窗口不会加载当前版本。');
        }
        targetCache.set(target.id, {
          url: target.url,
          checkedAt: now,
          installed: true,
          chat: true,
          attempts: 0,
          title: probe.title || target.title || '',
        });
        continue;
      }

      log(`发现聊天窗口：${probe.title || target.title || '未命名'}，正在注入...`);
      await connection.evaluate(INJECT_EXPRESSION, {
        returnByValue: false,
        awaitPromise: false,
        timeoutMs: 20000,
      });

      const verify = await connection.evaluate(VERIFY_EXPRESSION, { timeoutMs: 5000 });
      if (!verify?.installed) {
        throw new Error('注入后没有检测到脚本标记');
      }

      targetCache.set(target.id, {
        url: target.url,
        checkedAt: now,
        installed: true,
        chat: true,
        attempts: 0,
        title: verify.title || probe.title || target.title || '',
      });
      log(`已注入：${verify.title || probe.title || target.title || '未命名'}${verify.host ? '' : '（界面尚未出现，等待聊天记录加载）'}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const previous = targetCache.get(target.id);
      const shouldLog = !previous || previous.url !== target.url || now - (previous.lastErrorLoggedAt || 0) > 15000;
      targetCache.set(target.id, {
        url: target.url,
        checkedAt: now,
        installed: false,
        chat: false,
        attempts: attemptsBase + 1,
        title: target.title || '',
        lastErrorLoggedAt: shouldLog ? now : (previous?.lastErrorLoggedAt || 0),
      });
      if (shouldLog) {
        logError(`探测或注入失败（${target.title || target.id}）：${message}`);
      }
    } finally {
      connection?.close();
    }
  }

  for (const targetId of Array.from(targetCache.keys())) {
    if (!liveIds.has(targetId)) targetCache.delete(targetId);
  }
}

async function runScanLoop() {
  let lastPortErrorAt = 0;

  while (true) {
    try {
      await scanTargetsOnce();
    } catch (error) {
      const now = Date.now();
      if (now - lastPortErrorAt > 15000) {
        lastPortErrorAt = now;
        logError(error instanceof Error ? error.message : String(error));
        logError('请确认 Steam 仍在运行且以 -cef-enable-debugging 启动；如果 Steam 已关闭，请重新运行本脚本。');
      }
      if (options.once) process.exitCode = 1;
    }

    if (options.once) break;
    await sleep(1200);
  }
}

function shouldShowStartupMenu() {
  if (options.autoStart || options.once) return false;
  if (options.menu) return true;
  if (options.noPrompt) return false;
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

function buildManualStartInfo(paths, autoStartEnabled = false) {
  const steamExe = findSteamExe();
  const lines = [
    '手动启动本工具：',
    `  双击：${paths.manualLauncher}`,
    `  或运行：node "${paths.injectorFile}"`,
    '',
    '后台自动运行需要在 Steam 启动时开放本机调试端口。',
  ];
  if (steamExe) {
    lines.push(
      '  先完全退出 Steam，再运行：',
      `    "${steamExe}" -cef-enable-debugging`,
      autoStartEnabled
        ? '  Steam 启动后，后台监听会自动注入；也可以手动运行本工具。'
        : '  Steam 启动后，再运行本工具。',
    );
  } else {
    lines.push('  请退出 Steam，再以 -cef-enable-debugging 参数启动 Steam。');
  }
  return lines;
}

function printManualStartInfo(paths, autoStartEnabled = false) {
  for (const line of buildManualStartInfo(paths, autoStartEnabled)) console.log(line);
}

function waitForWatcherState(paths, expected, timeoutMs) {
  return waitUntil(() => getWatcherState(paths).running === expected, timeoutMs, 200);
}

async function ensureAutoStartSteamDebug(paths, settings, {
  allowElevation = false,
  onBeforeElevation = null,
} = {}) {
  const steamExe = findSteamExe();
  if (!steamExe) {
    return { ok: false, reason: '找不到 Steam 安装位置' };
  }
  const marker = await ensureSteamDebugMarker(steamExe, {
    allowElevation,
    onBeforeElevation,
    markerPath: settings.steamDebugMarkerManaged ? settings.steamDebugMarkerPath : '',
  });
  if (!marker.ok) return { ok: false, reason: marker.reason || '写入 Steam 调试标记失败', marker, steamExe };
  const managed = Boolean(settings.steamDebugMarkerManaged || marker.created);
  let nextSettings = settings;
  if (managed !== settings.steamDebugMarkerManaged ||
      (managed && marker.markerPath !== settings.steamDebugMarkerPath)) {
    nextSettings = writeAutoStartSettings({
      steamDebugMarkerManaged: managed,
      steamDebugMarkerPath: managed ? marker.markerPath : '',
    }, paths);
  }
  return { ok: true, marker, managed, settings: nextSettings, steamExe };
}

async function removeAutoStartSteamDebug(paths, settings, {
  allowElevation = false,
  onBeforeElevation = null,
} = {}) {
  if (!settings.steamDebugMarkerManaged) {
    return { ok: true, skipped: true, removed: false, settings };
  }
  const steamExe = findSteamExe();
  const marker = await removeSteamDebugMarker(steamExe, {
    allowElevation,
    onBeforeElevation,
    markerPath: settings.steamDebugMarkerPath,
  });
  if (!marker.ok) return { ok: false, reason: marker.reason || '移除 Steam 调试标记失败', marker, settings };
  const nextSettings = writeAutoStartSettings({
    steamDebugMarkerManaged: false,
    steamDebugMarkerPath: '',
  }, paths);
  return { ok: true, marker, removed: marker.removed, settings: nextSettings };
}

async function reconcileAutoStartState() {
  const paths = getAutoStartPaths();
  let settings = readAutoStartSettings(paths);
  if (paths.supported) {
    if (!settings.autoStartWithSteam) {
      if (settings.steamDebugMarkerManaged) {
        try {
          const cleanup = await removeAutoStartSteamDebug(paths, settings, { allowElevation: false });
          if (cleanup.ok) settings = cleanup.settings;
          else logError(`清理 Steam 调试端口标记失败：${cleanup.reason}`);
        } catch (error) {
          logError(`清理 Steam 调试端口标记失败：${error instanceof Error ? error.message : error}`);
        }
      }
      if (startupEntryExists(paths)) {
        try {
          removeStartupEntry(paths);
        } catch (error) {
          logError(`清理自动启动入口失败：${error instanceof Error ? error.message : error}`);
        }
      }
    } else {
      try {
        const marker = await ensureAutoStartSteamDebug(paths, settings, { allowElevation: false });
        if (marker.ok) settings = marker.settings;
        else logError(`Steam 调试端口标记同步失败：${marker.reason}。如果自动注入不生效，请在启动控制台关闭再开启自动启动（可能需要管理员权限）。`);
      } catch (error) {
        logError(`Steam 调试端口标记同步失败：${error instanceof Error ? error.message : error}`);
      }

      try {
        // 路径可能因为移动工具目录而改变，每次手动启动时都重新生成启动入口。
        writeStartupEntry(paths, settings.port);
      } catch (error) {
        logError(`更新自动启动入口失败：${error instanceof Error ? error.message : error}`);
      }

      const watcher = getWatcherState(paths);
      if (!watcher.running) {
        try {
          const result = await startWatcherHidden(paths);
          if (result.launched) {
            const started = await waitForWatcherState(paths, true, 8000);
            if (!started) {
              logError('后台监听进程尚未就绪；它可能仍在启动。如果稍后仍未运行，可关闭再开启自动启动；Windows 下次登录也会再次尝试启动。');
            }
          }
        } catch (error) {
          logError(`启动后台监听失败：${error instanceof Error ? error.message : error}`);
        }
      }
    }
  }
  return { paths, settings: readAutoStartSettings(paths), watcher: getWatcherState(paths) };
}

async function showStartupControlMenu() {
  const paths = getAutoStartPaths();
  let settings = readAutoStartSettings(paths);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  try {
    while (true) {
      const watcher = getWatcherState(paths);
      const steamExe = findSteamExe();
      const marker = getSteamDebugMarkerState(
        steamExe,
        settings.steamDebugMarkerManaged ? settings.steamDebugMarkerPath : '',
      );
      console.log('');
      console.log('============================================================');
      console.log(' Steam 聊天自动回复 · 启动控制台');
      console.log('============================================================');
      console.log(`Steam 启动后自动运行本工具：${settings.autoStartWithSteam ? '已开启' : '已关闭'}`);
      console.log(`Steam 调试端口标记：${marker.exists ? `已启用${settings.steamDebugMarkerManaged ? '（本工具配置）' : ''}` : '未启用'}`);
      console.log(`后台监听进程：${watcher.running ? `运行中（PID ${watcher.pid}）` : '未运行'}`);
      if (!settings.autoStartWithSteam) {
        console.log(`手动启动本工具：${paths.manualLauncher}`);
      } else if (!marker.exists) {
        console.log('警告：自动启动当前无法注入，Steam 调试端口标记未启用。');
        console.log('可关闭再开启自动启动来重新配置（可能需要管理员权限）。');
      }
      if (settings.autoStartWithSteam && !watcher.running) {
        console.log('后台监听进程尚未运行；可以关闭再开启自动启动来重试。');
      }
      console.log('------------------------------------------------------------');
      console.log(' [1] 立即运行自动回复（直接回车）');
      console.log(` [2] ${settings.autoStartWithSteam
        ? '关闭「Steam 启动后自动运行本工具」'
        : '开启「Steam 启动后自动运行本工具」（会配置 Steam 调试端口）'}`);
      console.log(' [3] 查看手动启动方法');
      console.log(' [0] 退出当前控制台（不改变自动启动状态）');
      console.log('============================================================');

      let answer;
      try {
        answer = (await rl.question('请选择 [1]: ')).trim();
      } catch (error) {
        return false;
      }
      if (answer === '' || answer === '1') break;
      if (answer === '0') return false;
      if (answer === '3') {
        printManualStartInfo(paths, settings.autoStartWithSteam);
        continue;
      }
      if (answer !== '2') {
        console.log('请输入 0、1、2 或 3。');
        continue;
      }
      if (!isAutoStartSupported()) {
        console.log('自动启动目前只支持 Windows。');
        continue;
      }

      if (!settings.autoStartWithSteam) {
        let debugReady;
        try {
          debugReady = await ensureAutoStartSteamDebug(paths, settings, {
            allowElevation: true,
            onBeforeElevation: () => {
              console.log('需要管理员权限：请在弹出的 Windows 用户账户控制窗口中允许配置 Steam 调试端口。');
            },
          });
        } catch (error) {
          console.log(`开启失败：${error instanceof Error ? error.message : error}`);
          settings = readAutoStartSettings(paths);
          continue;
        }
        if (!debugReady.ok) {
          console.log(`开启失败：${debugReady.reason || '无法配置 Steam 调试端口'}`);
          settings = readAutoStartSettings(paths);
          continue;
        }
        settings = debugReady.settings;

        try {
          settings = writeAutoStartSettings({ autoStartWithSteam: true, port: options.port }, paths);
          writeStartupEntry(paths, settings.port);
        } catch (error) {
          try { settings = writeAutoStartSettings({ autoStartWithSteam: false }, paths); } catch (rollbackError) {}
          try { removeStartupEntry(paths); } catch (rollbackError) {}
          if (debugReady.marker?.created && !debugReady.marker?.existed) {
            try {
              const cleanup = await removeAutoStartSteamDebug(paths, settings, {
                allowElevation: true,
                onBeforeElevation: () => {
                  console.log('正在撤销刚创建的 Steam 调试端口标记；请在弹出的管理员权限窗口中选择允许。');
                },
              });
              if (cleanup.ok) settings = cleanup.settings;
            } catch (rollbackError) {}
          }
          console.log(`开启失败：${error instanceof Error ? error.message : error}`);
          settings = readAutoStartSettings(paths);
          continue;
        }

        console.log('已开启「Steam 启动后自动运行本工具」。');
        if (debugReady.marker?.created && !debugReady.marker?.existed) {
          console.log(`${debugReady.marker?.elevated ? '已通过管理员权限' : '已'}创建 Steam 调试端口标记（以后正常启动 Steam 也会开放本机调试端口）。`);
        } else if (debugReady.marker?.existed) {
          console.log('检测到 Steam 调试端口标记已存在。');
        }
        console.log('以后正常启动 Steam 即可，无需输入调试命令。');
        console.log('如果 Steam 当前已经运行且没有开放调试端口，请完全退出后正常重新打开一次 Steam。');

        try {
          const result = await startWatcherHidden(paths);
          if (result.launched) {
            const started = await waitForWatcherState(paths, true, 8000);
            console.log(started
              ? '后台监听进程已启动。'
              : '后台监听进程尚未就绪；它可能仍在启动。如果稍后仍显示未运行，可关闭再开启自动启动；Windows 下次登录也会再次尝试启动。');
          }
        } catch (error) {
          console.log(`后台监听进程启动失败：${error instanceof Error ? error.message : error}`);
        }
      } else {
        try {
          settings = writeAutoStartSettings({ autoStartWithSteam: false }, paths);
        } catch (error) {
          console.log(`关闭失败：${error instanceof Error ? error.message : error}`);
          settings = readAutoStartSettings(paths);
          continue;
        }
        let startupRemoveError = null;
        try {
          removeStartupEntry(paths);
        } catch (error) {
          startupRemoveError = error;
        }

        console.log('已关闭「Steam 启动后自动运行本工具」。');
        try {
          const cleanup = await removeAutoStartSteamDebug(paths, settings, {
            allowElevation: true,
            onBeforeElevation: () => {
              console.log('需要管理员权限才能移除 Steam 调试端口标记；请在弹出的 Windows 用户账户控制窗口中允许。');
            },
          });
          if (!cleanup.ok) {
            console.log(`未能移除 Steam 调试端口标记：${cleanup.reason}。它仍可能在 Steam 启动时开放调试端口。`);
          } else {
            settings = cleanup.settings;
            if (cleanup.removed) {
              console.log('已移除本工具创建的 Steam 调试端口标记。');
            } else if (cleanup.skipped) {
              const currentMarker = getSteamDebugMarkerState(
                findSteamExe(),
                settings.steamDebugMarkerManaged ? settings.steamDebugMarkerPath : '',
              );
              if (currentMarker.exists) console.log('Steam 调试端口标记不是本工具配置的，保持不变。');
            }
          }
        } catch (error) {
          console.log(`移除 Steam 调试端口标记失败：${error instanceof Error ? error.message : error}`);
        }
        if (startupRemoveError) {
          console.log(`注意：删除 Windows 启动项失败：${startupRemoveError instanceof Error ? startupRemoveError.message : startupRemoveError}`);
        }
        printManualStartInfo(paths, false);
        const stopped = await waitForWatcherState(paths, false, 6000);
        console.log(stopped ? '后台监听进程已停止。' : '后台监听进程会在几秒内自行退出。');
      }
    }
  } finally {
    rl.close();
  }

  return true;
}

async function runAutoStartWatcher() {
  if (!isAutoStartSupported()) return;
  const paths = getAutoStartPaths();
  if (!readAutoStartSettings(paths).autoStartWithSteam) return;

  const lock = acquireWatcherLock(paths, options.port);
  if (!lock.acquired) return;

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseWatcherLock(paths);
  };
  process.once('exit', release);
  process.once('SIGINT', () => { release(); process.exit(0); });
  process.once('SIGTERM', () => { release(); process.exit(0); });

  try {
    while (true) {
      if (!readAutoStartSettings(paths).autoStartWithSteam) break;

      const probe = await probeCdpPort();
      if (!probe.reachable) {
        if (options.once) break;
        await sleep(2500);
        continue;
      }

      try {
        await scanTargetsOnce();
      } catch (error) {
        // 后台进程没有可见控制台；端口暂时消失时继续等待 Steam 重新启动。
        if (options.once) break;
        await sleep(1200);
        continue;
      }

      if (options.once) break;
      await sleep(1200);
    }
  } finally {
    release();
  }
}

async function main() {
  if (options.autoStart) {
    await runAutoStartWatcher();
    return;
  }

  log(`Steam 聊天自动回复 · 客户端注入器 v${VERSION}`);
  log(`调试端口：${CDP_BASE}`);
  log('按 Ctrl+C 可退出。保持本窗口开启，Steam 聊天窗口右下角会出现「自动回复」按钮。');
  if (!options.includeOverlay) {
    log('默认跳过游戏内 Steam 悬浮界面的聊天窗口，避免同一好友被两个窗口重复回复；如需使用请加 --include-overlay。');
  }

  if (!options.once) {
    try {
      await reconcileAutoStartState();
    } catch (error) {
      logError(`同步自动启动状态时出错：${error instanceof Error ? error.message : error}`);
    }
  }

  if (shouldShowStartupMenu()) {
    const proceed = await showStartupControlMenu();
    if (!proceed) return;
  }

  const ready = await ensureDebugMode();
  if (!ready) process.exit(1);

  if (options.once) {
    log('执行一次扫描...');
    await runScanLoop();
    return;
  }

  log('正在等待 Steam 聊天窗口。请打开任意好友聊天窗口；注入成功后右下角会出现「自动回复」按钮。');
  await runScanLoop();
}

main().catch((error) => {
  logError(error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
});
