#!/usr/bin/env node
// 回归测试：Windows 启动控制台菜单、自动启动入口、后台等待进程。
//
// 运行：
//   node tests/auto-start.test.mjs
//
// 测试只使用临时目录和未使用的端口 65534，不会修改当前用户的“启动”文件夹，
// 不会连接 Steam，也不会启动 Steam。需要 Node.js 22+ 和 Windows。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildStartupVbs,
  getAutoStartPaths,
  getWatcherState,
  writeAutoStartSettings,
  writeStartupEntry,
} from '../steam-auto-start.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const INJECTOR = path.resolve(scriptDir, '..', 'steam-client-inject.mjs');
const UNUSED_PORT = 65534;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function makeRoot(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `sar-autostart-${label}-`));
}

function createPaths(root) {
  const dataDir = path.join(root, 'data');
  const startupDir = path.join(root, 'startup');
  const steamDir = path.join(root, 'steam');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(startupDir, { recursive: true });
  fs.mkdirSync(steamDir, { recursive: true });
  const steamExe = path.join(steamDir, 'steam.exe');
  fs.writeFileSync(steamExe, '');
  return {
    ...getAutoStartPaths({ dataDir, startupDir }),
    steamDir,
    steamExe,
    steamDebugMarker: path.join(steamDir, '.cef-enable-remote-debugging'),
  };
}

async function waitFor(check, timeoutMs, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(intervalMs);
  }
  return false;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function runInjector(args, env, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [INJECTOR, ...args], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 30000);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`Injector timed out. stdout=${stdout} stderr=${stderr}`));
        return;
      }
      resolve({ code, signal, stdout, stderr });
    });
    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

function longRunningInjector(args, env) {
  const child = spawn(process.execPath, [INJECTOR, ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const completion = new Promise((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, completion };
}

async function waitForExit(completion, timeoutMs) {
  return await Promise.race([
    completion,
    sleep(timeoutMs).then(() => null),
  ]);
}

function baseEnv(paths, extra = {}) {
  return {
    ...process.env,
    STEAM_AUTO_REPLY_DATA_DIR: paths.dataDir,
    STEAM_AUTO_REPLY_STARTUP_DIR: paths.startupDir,
    STEAM_PATH: paths.steamDir,
    ...extra,
  };
}

async function testMenuToggle() {
  const root = makeRoot('menu');
  const paths = createPaths(root);
  const env = baseEnv(paths, { STEAM_AUTO_REPLY_TEST_SKIP_WATCHER: '1' });
  try {
    const enable = await runInjector(['--menu', '--no-prompt', '--port', String(UNUSED_PORT)], env, '2\n0\n');
    assert(enable.code === 0, `menu enable exit code was ${enable.code}\n${enable.stderr}`);
    assert(enable.stdout.includes('已开启「Steam 启动后自动运行本工具」'), 'menu did not report enabling auto-start');
    assert(enable.stdout.includes('创建 Steam 调试端口标记'), 'menu did not report creating the Steam debug marker');

    const settingsPath = path.join(paths.dataDir, 'settings.json');
    const startupPath = path.join(paths.startupDir, 'SteamAutoReply.vbs');
    let settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert(settings.autoStartWithSteam === true, 'settings file did not enable auto-start');
    assert(settings.port === UNUSED_PORT, 'settings file did not store the port');
    assert(settings.steamDebugMarkerManaged === true, 'settings file did not record debug marker ownership');
    assert(settings.steamDebugMarkerPath === paths.steamDebugMarker, 'settings file did not store the debug marker path');
    assert(fs.existsSync(paths.steamDebugMarker), 'Steam debug marker was not created in the temporary Steam directory');
    assert(fs.existsSync(startupPath), 'startup VBS was not created');

    const vbsBuffer = fs.readFileSync(startupPath);
    assert(vbsBuffer[0] === 0xff && vbsBuffer[1] === 0xfe, 'startup VBS is not UTF-16 LE with BOM');
    const vbs = vbsBuffer.toString('utf16le');
    assert(vbs.includes('--auto-start') && vbs.includes(`--port ${UNUSED_PORT}`), 'startup VBS arguments are incomplete');
    assert(vbs.includes('steam-client-inject.mjs'), 'startup VBS does not reference the injector');
    assert(vbs.includes('0, False'), 'startup VBS does not start the watcher hidden');

    const disable = await runInjector(['--menu', '--no-prompt', '--port', String(UNUSED_PORT)], env, '2\n0\n');
    assert(disable.code === 0, `menu disable exit code was ${disable.code}\n${disable.stderr}`);
    assert(disable.stdout.includes('已关闭「Steam 启动后自动运行本工具」'), 'menu did not report disabling auto-start');
    assert(disable.stdout.includes('已移除本工具创建的 Steam 调试端口标记'), 'menu did not report removing the debug marker');
    assert(disable.stdout.includes('手动启动本工具'), 'menu did not show the manual start section');
    assert(disable.stdout.includes('启动自动回复.cmd'), 'manual start section does not include the launcher path');
    assert(disable.stdout.includes('-cef-enable-debugging'), 'manual start section does not include the Steam debug hint');
    settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert(settings.autoStartWithSteam === false, 'settings file did not disable auto-start');
    assert(settings.steamDebugMarkerManaged === false, 'settings file still claims ownership of the debug marker');
    assert(!fs.existsSync(paths.steamDebugMarker), 'Steam debug marker was not removed after disabling');
    assert(!fs.existsSync(startupPath), 'startup VBS was not removed after disabling');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testPreexistingSteamDebugMarkerIsPreserved() {
  const root = makeRoot('marker-existing');
  const paths = createPaths(root);
  const env = baseEnv(paths, { STEAM_AUTO_REPLY_TEST_SKIP_WATCHER: '1' });
  try {
    fs.writeFileSync(paths.steamDebugMarker, '');
    const enable = await runInjector(['--menu', '--no-prompt', '--port', String(UNUSED_PORT)], env, '2\n0\n');
    assert(enable.code === 0, `menu enable exit code was ${enable.code}\n${enable.stderr}`);
    assert(enable.stdout.includes('检测到 Steam 调试端口标记已存在'), 'menu did not report the existing debug marker');
    const settingsPath = path.join(paths.dataDir, 'settings.json');
    let settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert(settings.autoStartWithSteam === true, 'auto-start was not enabled with an existing debug marker');
    assert(settings.steamDebugMarkerManaged === false, 'an existing debug marker should not be marked as created by the tool');

    const disable = await runInjector(['--menu', '--no-prompt', '--port', String(UNUSED_PORT)], env, '2\n0\n');
    assert(disable.code === 0, `menu disable exit code was ${disable.code}\n${disable.stderr}`);
    settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert(settings.autoStartWithSteam === false, 'auto-start was not disabled with an existing debug marker');
    assert(fs.existsSync(paths.steamDebugMarker), 'a pre-existing Steam debug marker was removed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testWatcherLifecycle() {
  const root = makeRoot('watcher');
  const paths = createPaths(root);
  const env = baseEnv(paths);
  let watcher;
  let second;
  try {
    writeAutoStartSettings({ autoStartWithSteam: true, port: UNUSED_PORT }, paths);
    watcher = longRunningInjector(['--auto-start', '--port', String(UNUSED_PORT)], env);

    const started = await waitFor(() => fs.existsSync(paths.watcherFile), 10000, 100);
    assert(started, 'watcher did not create its lock file');

    const lock = JSON.parse(fs.readFileSync(paths.watcherFile, 'utf8'));
    assert(Number.isInteger(Number(lock.pid)) && isAlive(Number(lock.pid)), 'watcher lock does not contain a live PID');
    assert(!watcher.child.killed, 'watcher exited unexpectedly');

    second = longRunningInjector(['--auto-start', '--port', String(UNUSED_PORT)], env);
    const secondResult = await waitForExit(second.completion, 5000);
    assert(secondResult, 'second watcher did not exit; single-instance lock failed');

    writeAutoStartSettings({ autoStartWithSteam: false }, paths);
    const stopped = await waitFor(() => !fs.existsSync(paths.watcherFile), 12000, 200);
    assert(stopped, 'watcher did not exit after auto-start was disabled');
    const firstResult = await waitForExit(watcher.completion, 5000);
    assert(firstResult, 'watcher process did not exit after disabling auto-start');
  } finally {
    try { watcher?.child.kill(); } catch {}
    try { second?.child.kill(); } catch {}
    try { writeAutoStartSettings({ autoStartWithSteam: false }, paths); } catch {}
    await sleep(300);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testWscriptLaunchesWatcherHidden() {
  if (process.platform !== 'win32') return { skipped: 'not Windows' };
  const root = makeRoot('wscript');
  const paths = createPaths(root);
  const env = baseEnv(paths);
  let wscriptPid = null;
  try {
    writeAutoStartSettings({ autoStartWithSteam: true, port: UNUSED_PORT }, paths);
    writeStartupEntry(paths, UNUSED_PORT);
    const vbs = buildStartupVbs({
      nodeExe: paths.nodeExe,
      injectorFile: paths.injectorFile,
      port: UNUSED_PORT,
    });
    assert(vbs.includes('WScript.Shell') && vbs.includes('0, False'), 'generated VBS is missing the hidden launch call');

    const launcher = spawn('wscript.exe', ['//B', paths.startupFile], {
      env,
      stdio: 'ignore',
      windowsHide: true,
    });
    await waitFor(() => launcher.exitCode !== null || launcher.signalCode !== null, 5000, 50);

    const started = await waitFor(() => fs.existsSync(paths.watcherFile), 12000, 100);
    assert(started, 'wscript-launched watcher did not create its lock file');
    const lock = JSON.parse(fs.readFileSync(paths.watcherFile, 'utf8'));
    wscriptPid = Number(lock.pid);
    assert(isAlive(wscriptPid), 'wscript-launched watcher lock PID is not alive');

    writeAutoStartSettings({ autoStartWithSteam: false }, paths);
    const stopped = await waitFor(() => !fs.existsSync(paths.watcherFile), 15000, 200);
    assert(stopped, 'wscript-launched watcher did not stop after disabling auto-start');
    const dead = await waitFor(() => !isAlive(wscriptPid), 5000, 200);
    assert(dead, 'wscript-launched watcher process is still alive after disabling auto-start');
  } finally {
    try { writeAutoStartSettings({ autoStartWithSteam: false }, paths); } catch {}
    if (wscriptPid && isAlive(wscriptPid)) {
      try { process.kill(wscriptPid); } catch {}
    }
    await sleep(400);
    fs.rmSync(root, { recursive: true, force: true });
  }
  return { skipped: null };
}

async function main() {
  if (process.platform !== 'win32') {
    console.log('非 Windows 环境，跳过自动启动测试。');
    return;
  }
  const tests = [
    ['startup control menu toggles and manual start info', testMenuToggle],
    ['pre-existing Steam debug marker is preserved', testPreexistingSteamDebugMarkerIsPreserved],
    ['watcher waits, rejects a second instance, and exits when disabled', testWatcherLifecycle],
    ['WScript startup entry launches the hidden watcher', testWscriptLaunchesWatcherHidden],
  ];
  let passed = 0;
  for (const [name, test] of tests) {
    try {
      await test();
      console.log(`PASS ${name}`);
      passed += 1;
    } catch (error) {
      console.error(`FAIL ${name}: ${error.message}`);
      process.exitCode = 1;
    }
  }
  console.log(`\n${passed}/${tests.length} checks passed.`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
