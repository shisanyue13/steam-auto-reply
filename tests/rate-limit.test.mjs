#!/usr/bin/env node
// 回归测试：连发保护、多规则同时触发、后台计时器节流、多聊天标签页后台自动回复、多独立聊天窗口与配置同步、Steam 发送失败退避、表单防双提交、持续发送、对话对象/规则/持续发送折叠、表情包自动扫描。
//
// 运行：
//   node tests/rate-limit.test.mjs
//   SAR_BROWSER="C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" node tests/rate-limit.test.mjs
//
// 要求 Node.js 22+ 和可用的 Chrome/Edge。测试使用无头浏览器和本地模拟聊天页面，
// 不会连接 Steam，也不会向任何真实好友发送消息。

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const CORE_PATH = path.resolve(scriptDir, '..', 'steam-auto-reply.user.js');
const CORE = fs.readFileSync(CORE_PATH, 'utf8');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findBrowser() {
  const configured = process.env.SAR_BROWSER;
  if (configured) {
    if (!fs.existsSync(configured)) throw new Error(`SAR_BROWSER 指向的文件不存在：${configured}`);
    return configured;
  }

  const candidates = [];
  if (process.platform === 'win32') {
    candidates.push(
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      process.env.LOCALAPPDATA
        ? path.join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe')
        : '',
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    );
  }

  const found = candidates.filter(Boolean).find((candidate) => fs.existsSync(candidate));
  if (!found) {
    throw new Error('找不到 Chrome/Edge。请安装一个，或通过 SAR_BROWSER 指定可执行文件路径。');
  }
  return found;
}

const fixtureHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>TestFriend</title>
<style>
  html, body { margin: 0; height: 100%; background: #202225; color: #ddd; font: 13px/1.4 Arial, sans-serif; }
  #chat { display: flex; flex-direction: column; height: 100%; }
  .chatHistory { flex: 1; overflow: auto; padding: 8px; min-height: 200px; }
  .ChatMessageBlock { display: flex; gap: 8px; padding: 4px 0; }
  .ChatSpeaker { width: 80px; flex: none; color: #aaa; }
  .speakerName { font-weight: bold; }
  .speakerTimeStamp { font-size: 10px; color: #888; }
  .msg { background: #2f3136; border-radius: 6px; padding: 4px 8px; max-width: 70%; }
  .msg.isCurrentUser { background: #3b5b8a; }
  .msgText { white-space: pre-wrap; overflow-wrap: anywhere; }
  .msg.ChatMessageErrorSending { outline: 2px solid #e04b4b; }
  .ChatMessageErrorSendingAlert { color: #ff9c9c; font-size: 11px; margin-bottom: 4px; }
  #composer { padding: 8px; background: #18191c; display: flex; gap: 8px; }
  #composer textarea { flex: 1; min-height: 48px; resize: none; }
  #emojiButton { margin: 4px 8px; width: 40px; height: 40px; }
  #emojiButton svg { width: 32px; height: 32px; }
  #emojiPanel { position: fixed; right: 12px; top: 12px; width: 260px; background: #333; border: 1px solid #666; padding: 8px; z-index: 5; }
  #emojiPanel[hidden] { display: none; }
  #emojiPanel:focus { outline: none; }
  #emojiTabs { display: flex; gap: 6px; margin-bottom: 6px; }
  .fake-tab-button, .fake-tab-inner { display: inline-flex; }
  .fake-tab { display: inline-flex; width: 36px; height: 36px; align-items: center; justify-content: center; cursor: pointer; background: #444; }
  .fake-tab svg { width: 28px; height: 28px; }
  #emojiGrid { display: flex; flex-wrap: wrap; gap: 6px; }
  #emojiGrid img { width: 36px; height: 36px; }
</style>
</head>
<body>
<div id="chat">
  <div class="chatHistory">
    <div class="ChatMessageBlock">
      <div class="ChatSpeaker"><div class="speakerName">Friend</div><div class="speakerTimeStamp">00:00</div></div>
      <div class="msg"><div class="msgText">Hello history</div></div>
    </div>
  </div>
  <form id="composer">
    <textarea id="chatInput" maxlength="5000" placeholder="输入消息"></textarea>
    <button id="sendButton" type="submit" title="发送" disabled>发送</button>
  </form>
  <button id="emojiButton" type="button" title="表情包"><svg viewBox="0 0 36 36"><path d="M18 3C15.0333 3 12.1332 3.87973"/></svg></button>
</div>
<div id="emojiPanel" tabindex="0" hidden>
  <div id="emojiTabs">
    <div class="fake-tab-button" role="button" tabindex="0"><div class="fake-tab-inner"><span class="fake-tab" title="表情"><svg viewBox="0 0 36 36"><path d="M18 3C15.0333 3 12.1332 3.87973"/></svg></span></div></div>
    <div class="fake-tab-button" role="button" tabindex="0"><div class="fake-tab-inner"><span class="fake-tab" title="贴纸"><svg viewBox="0 0 36 36"><path d="M8 4C5.79086 4 4 5.79086 4 8V27"/></svg></span></div></div>
  </div>
  <div id="emojiGrid"></div>
</div>
<script>
(() => {
  const history = document.querySelector('.chatHistory');
  const form = document.getElementById('composer');
  const input = document.getElementById('chatInput');
  const button = document.getElementById('sendButton');
  const state = { sent: [], failNext: 0, incomingSeq: 0 };
  let clock = 0;

  function createBlock({ own, text, errorText }) {
    const block = document.createElement('div');
    block.className = 'ChatMessageBlock';
    const speaker = document.createElement('div');
    speaker.className = 'ChatSpeaker' + (own ? ' isCurrentUser' : '');
    const speakerName = document.createElement('div');
    speakerName.className = 'speakerName';
    speakerName.textContent = own ? 'Me' : 'Friend';
    const stamp = document.createElement('div');
    stamp.className = 'speakerTimeStamp';
    stamp.textContent = '00:' + String(clock).padStart(2, '0');
    clock += 1;
    speaker.append(speakerName, stamp);
    const msg = document.createElement('div');
    msg.className = 'msg' + (own ? ' isCurrentUser' : '');
    const msgText = document.createElement('div');
    msgText.className = 'msgText';
    msgText.textContent = text;
    msg.append(msgText);
    if (errorText) {
      const alert = document.createElement('div');
      alert.className = 'ChatMessageErrorSendingAlert';
      alert.textContent = errorText;
      msg.prepend(alert);
      msg.classList.add('ChatMessageErrorSending');
    }
    block.append(speaker, msg);
    return { block, msg };
  }

  function markError(msg) {
    msg.classList.add('ChatMessageErrorSending');
    if (!msg.querySelector('.ChatMessageErrorSendingAlert')) {
      const alert = document.createElement('div');
      alert.className = 'ChatMessageErrorSendingAlert';
      alert.textContent = '您在短时间内发送消息过多。请稍后再试。';
      msg.prepend(alert);
    }
  }

  function appendIncoming(text) {
    const item = createBlock({ own: false, text });
    history.append(item.block);
    history.scrollTop = history.scrollHeight;
    state.incomingSeq += 1;
    return item.block;
  }

  function appendOwn(text, options = {}) {
    const item = createBlock({ own: true, text, errorText: options.errorText });
    history.append(item.block);
    history.scrollTop = history.scrollHeight;
    return item;
  }

  function sendFromInput() {
    const text = input.value;
    if (!text.trim()) return;
    const shouldFail = state.failNext > 0;
    if (shouldFail) state.failNext -= 1;
    const item = appendOwn(text);
    state.sent.push(text);
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    button.disabled = true;
    if (shouldFail) {
      setTimeout(() => markError(item.msg), 30);
    }
  }

  input.addEventListener('input', () => {
    button.disabled = input.value.trim() === '';
  });
  // 模拟 Steam：发送按钮有 onClick 发送路径，同时位于 form 中还有 onSubmit 路径。
  button.addEventListener('click', () => sendFromInput());
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    sendFromInput();
  });

  const emojiButton = document.getElementById('emojiButton');
  const emojiPanel = document.getElementById('emojiPanel');
  const emojiGrid = document.getElementById('emojiGrid');
  const emojiTabs = Array.from(document.querySelectorAll('.fake-tab'));
  const emojiItems = {
    emoticon: [
      { name: 'TestEmoticonA', src: '/economy/emoticon/TestEmoticonA' },
      { name: 'TestEmoticonB', src: '/economy/emoticon/TestEmoticonB' },
    ],
    sticker: [
      { name: 'TestStickerA', src: '/economy/sticker/TestStickerA' },
      { name: 'TestStickerB', src: '/economy/sticker/TestStickerB' },
    ],
  };
  function renderEmojiTab(kind) {
    const fragment = document.createDocumentFragment();
    for (const item of emojiItems[kind] || []) {
      const image = document.createElement('img');
      image.src = item.src;
      image.alt = item.name;
      fragment.append(image);
    }
    emojiGrid.replaceChildren(fragment);
  }
  emojiButton.addEventListener('click', () => {
    if (emojiPanel.hidden) {
      emojiPanel.hidden = false;
      emojiGrid.replaceChildren();
    } else {
      emojiPanel.hidden = true;
      emojiGrid.replaceChildren();
    }
  });
  for (const tab of emojiTabs) {
    tab.addEventListener('click', () => renderEmojiTab(tab.title === '贴纸' ? 'sticker' : 'emoticon'));
  }
  emojiPanel.addEventListener('focusout', (event) => {
    if (emojiPanel.hidden) return;
    if (event.relatedTarget && emojiPanel.contains(event.relatedTarget)) return;
    emojiPanel.hidden = true;
    emojiGrid.replaceChildren();
  });

  window.__sarTest = {
    addIncoming: appendIncoming,
    addOwnError: (text) => appendOwn(text, { errorText: '您在短时间内发送消息过多。请稍后再试。' }),
    getSent: () => state.sent.slice(),
    resetSent: () => { state.sent.length = 0; },
    failNextSends: (count) => { state.failNext = count; },
  };
})();
</script>
</body>
</html>`;

const otherWindowFixtureHtml = fixtureHtml
  .replace('<title>TestFriend</title>', '<title>OtherFriend</title>')
  .replace('<div class="speakerName">Friend</div>', '<div class="speakerName">OtherFriend</div>')
  .replace("speakerName.textContent = own ? 'Me' : 'Friend';", "speakerName.textContent = own ? 'Me' : 'OtherFriend';");

const multiFixtureHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>Friend A</title>
<style>
  html, body { margin: 0; height: 100%; background: #202225; color: #ddd; font: 13px/1.4 Arial, sans-serif; }
  .multiChatDialog { display: flex; flex-direction: column; height: 100%; }
  .ChatTabs { display: flex; gap: 4px; padding: 6px; background: #111; }
  .chatTab { padding: 5px 12px; border: 1px solid #444; border-radius: 4px; cursor: default; }
  .chatTab.active { background: #3b5b8a; }
  .chatDialogs { flex: 1; min-height: 0; }
  .chatWindow { display: flex; flex-direction: column; height: 100%; }
  .chatHistory { flex: 1; overflow: auto; padding: 8px; min-height: 100px; }
  .ChatMessageBlock { display: flex; gap: 8px; padding: 4px 0; }
  .ChatSpeaker { width: 80px; flex: none; color: #aaa; }
  .speakerName { font-weight: bold; }
  .speakerTimeStamp { font-size: 10px; color: #888; }
  .msg { background: #2f3136; border-radius: 6px; padding: 4px 8px; max-width: 70%; }
  .msg.isCurrentUser { background: #3b5b8a; }
  .msgText { white-space: pre-wrap; overflow-wrap: anywhere; }
  .msg.ChatMessageErrorSending { outline: 2px solid #e04b4b; }
  .ChatMessageErrorSendingAlert { color: #ff9c9c; font-size: 11px; margin-bottom: 4px; }
  .chatEntry { padding: 8px; background: #18191c; }
  .chatEntry form { display: flex; gap: 8px; }
  .chatEntry textarea { flex: 1; min-height: 48px; resize: none; }
  .chatHeader { height: 0; }
</style>
</head>
<body>
<div class="multiChatDialog">
  <div class="ChatTabs" role="tablist">
    <div class="chatTab active" role="button" tabindex="0" data-chat="a" aria-selected="true"><div class="labelHolder">Friend A</div></div>
    <div class="chatTab" role="button" tabindex="0" data-chat="b" aria-selected="false"><div class="labelHolder">Friend B</div></div>
  </div>
  <div class="chatDialogs">
    <div class="chatWindow" data-chat="a" data-activechat="true">
      <div class="chatHeader"></div>
      <div class="chatHistory"></div>
      <div class="chatEntry">
        <form class="composer">
          <textarea maxlength="5000" placeholder="输入消息"></textarea>
          <button type="submit" title="发送" disabled>发送</button>
        </form>
      </div>
    </div>
    <div class="chatWindow" data-chat="b" data-activechat="false" style="display: none">
      <div class="chatHeader"></div>
      <div class="chatHistory"></div>
      <div class="chatEntry">
        <form class="composer">
          <textarea maxlength="5000" placeholder="输入消息"></textarea>
          <button type="submit" title="发送" disabled>发送</button>
        </form>
      </div>
    </div>
  </div>
</div>
<script>
(() => {
  const labels = { a: 'Friend A', b: 'Friend B' };
  const uniqueIds = { a: 'f1000000001', b: 'f1000000002' };
  const state = { sent: [], failNext: { a: 0, b: 0 } };
  let clock = 0;

  function createBlock({ own, text, chat }) {
    const block = document.createElement('div');
    block.className = 'ChatMessageBlock';
    const speaker = document.createElement('div');
    speaker.className = 'ChatSpeaker' + (own ? ' isCurrentUser' : '');
    const speakerName = document.createElement('div');
    speakerName.className = 'speakerName';
    speakerName.textContent = own ? 'Me' : labels[chat];
    const stamp = document.createElement('div');
    stamp.className = 'speakerTimeStamp';
    stamp.textContent = '00:' + String(clock).padStart(2, '0');
    clock += 1;
    speaker.append(speakerName, stamp);
    const msg = document.createElement('div');
    msg.className = 'msg' + (own ? ' isCurrentUser' : '');
    const msgText = document.createElement('div');
    msgText.className = 'msgText';
    msgText.textContent = text;
    msg.append(msgText);
    block.append(speaker, msg);
    return { block, msg };
  }

  function markError(msg) {
    msg.classList.add('ChatMessageErrorSending');
    if (!msg.querySelector('.ChatMessageErrorSendingAlert')) {
      const alert = document.createElement('div');
      alert.className = 'ChatMessageErrorSendingAlert';
      alert.textContent = '您在短时间内发送消息过多。请稍后再试。';
      msg.prepend(alert);
    }
  }

  const views = Array.from(document.querySelectorAll('.chatWindow'));
  const tabs = Array.from(document.querySelectorAll('.ChatTabs [role="button"]'));
  for (const tab of tabs) {
    const chat = tab.dataset.chat;
    tab['__reactFiber$sarTest'] = {
      memoizedProps: { tab: { GetUniqueID: () => uniqueIds[chat], GetTabName: () => labels[chat] } },
      return: null,
    };
  }
  for (const view of views) {
    const chat = view.dataset.chat;
    view['__reactFiber$sarTest'] = {
      memoizedProps: { chatView: { chat: { unique_id: uniqueIds[chat], name: labels[chat] } } },
      return: null,
    };
    const history = view.querySelector('.chatHistory');
    const input = view.querySelector('textarea');
    const form = view.querySelector('form');
    const button = view.querySelector('button');
    const first = createBlock({ own: false, text: 'Hello ' + labels[chat], chat });
    history.append(first.block);

    function sendFromInput() {
      const text = input.value;
      if (!text.trim()) return;
      const item = createBlock({ own: true, text, chat });
      history.append(item.block);
      state.sent.push({ chat, name: labels[chat], text });
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      button.disabled = true;
      if (state.failNext[chat] > 0) {
        state.failNext[chat] -= 1;
        setTimeout(() => markError(item.msg), 30);
      }
    }
    input.addEventListener('input', () => {
      button.disabled = input.value.trim() === '';
    });
    button.addEventListener('click', sendFromInput);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      sendFromInput();
    });
  }

  function activate(chat) {
    if (!labels[chat]) return false;
    for (const view of views) {
      const active = view.dataset.chat === chat;
      view.style.display = active ? 'flex' : 'none';
      view.setAttribute('data-activechat', active ? 'true' : 'false');
    }
    for (const tab of tabs) {
      const active = tab.dataset.chat === chat;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    document.title = labels[chat];
    return true;
  }

  function resolveChat(value) {
    if (labels[value]) return value;
    const found = Object.keys(labels).find((key) => labels[key] === value);
    return found || value;
  }

  function addIncoming(chat, text) {
    const key = resolveChat(chat);
    if (!key || !labels[key]) return false;
    const targetView = views.find((view) => view.dataset.chat === key);
    const history = targetView?.querySelector('.chatHistory');
    if (!history) return false;
    const item = createBlock({ own: false, text, chat: key });
    history.append(item.block);
    return true;
  }

  window.__multiTest = {
    activate,
    addIncoming,
    getActive: () => (document.title === 'Friend B' ? 'b' : 'a'),
    getSent: () => state.sent.map((item) => ({ chat: item.chat, name: item.name, text: item.text })),
    failNextSends: (chat, count) => {
      const key = resolveChat(chat);
      if (state.failNext[key] === undefined) return false;
      state.failNext[key] = count;
      return true;
    },
    resetSent: () => { state.sent.length = 0; },
  };
})();
</script>
</body>
</html>`;

class Cdp {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
        else pending.resolve(message.result);
        return;
      }
      const handlers = this.listeners.get(message.method);
      if (handlers) for (const handler of Array.from(handlers)) handler(message.params);
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(handler);
  }

  off(method, handler) {
    this.listeners.get(method)?.delete(handler);
  }

  async waitForEvent(method, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off(method, onEvent);
        reject(new Error(`Timed out waiting for ${method}`));
      }, timeoutMs);
      const onEvent = (params) => {
        clearTimeout(timer);
        this.off(method, onEvent);
        resolve(params);
      };
      this.on(method, onEvent);
    });
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (result.exceptionDetails) {
    const details = result.exceptionDetails;
    const text = details.exception?.description || details.text || JSON.stringify(details);
    throw new Error(`Page evaluation failed: ${text}`);
  }
  return result.result?.value;
}

async function waitFor(cdp, expression, timeoutMs = 5000, label = expression) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await evaluate(cdp, expression);
      if (last) return last;
    } catch (error) {
      last = error.message;
    }
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(last)}`);
}

async function readDevToolsPort(profileDir, timeoutMs = 30000) {
  const file = path.join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      if (lines[0] && Number(lines[0])) return { port: Number(lines[0]), browserPath: lines[1] || '' };
    } catch {}
    await sleep(100);
  }
  throw new Error('DevToolsActivePort not found');
}

async function main() {
  if (typeof WebSocket === 'undefined' || typeof fetch === 'undefined') {
    throw new Error('需要 Node.js 22 或更高版本（内置 fetch / WebSocket）。');
  }
  const browserPath = findBrowser();

  const server = http.createServer((request, response) => {
    if (request.url === '/fixture-multitab' || request.url.startsWith('/fixture-multitab?')) {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(multiFixtureHtml);
      return;
    }
    if (request.url === '/fixture-other' || request.url.startsWith('/fixture-other?')) {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(otherWindowFixtureHtml);
      return;
    }
    if (request.url === '/fixture' || request.url.startsWith('/fixture?')) {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(fixtureHtml);
      return;
    }
    if (request.url.startsWith('/economy/emoticon/') || request.url.startsWith('/economy/sticker/')) {
      response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
      response.end('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#888"/></svg>');
      return;
    }
    response.writeHead(404);
    response.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const serverPort = server.address().port;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sar-edge-'));
  const browser = spawn(browserPath, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true });

  let cdp;
  try {
    const devtools = await readDevToolsPort(profileDir);
    const port = devtools.port;
    let targets;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`);
        targets = await response.json();
        if (targets.some((target) => target.type === 'page')) break;
      } catch {}
      await sleep(100);
    }
    const page = targets?.find((target) => target.type === 'page');
    if (!page) throw new Error('No page target');
    cdp = new Cdp(page.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    const failures = [];
    const checks = [];
    const check = (name, condition, detail) => {
      const passed = Boolean(condition);
      checks.push({ name, passed, detail });
      if (!passed) failures.push({ name, detail });
      console.log(`${passed ? 'PASS' : 'FAIL'} ${name}${passed ? '' : ` :: ${JSON.stringify(detail)}`}`);
    };

    const uncaught = [];
    cdp.on('Runtime.exceptionThrown', (params) => {
      uncaught.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'unknown exception');
    });
    const consoleMessages = [];
    cdp.on('Runtime.consoleAPICalled', (params) => {
      const text = (params.args || []).map((arg) => arg.value ?? arg.description ?? '').join(' ');
      if (params.type === 'error' || params.type === 'warning') consoleMessages.push(`${params.type}: ${text}`);
    });

    async function loadFixture(query, fixturePath = '/fixture') {
      const loaded = cdp.waitForEvent('Page.loadEventFired', 10000);
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${serverPort}${fixturePath}?case=${query}&t=${Date.now()}` });
      await loaded;
      await evaluate(cdp, 'localStorage.clear(); sessionStorage.clear();');
      return evaluate(cdp, 'Boolean(window.__sarTest || window.__multiTest)');
    }

    async function injectCore() {
      await evaluate(cdp, CORE);
      await waitFor(cdp, 'Boolean(window.__SteamAutoReply && window.__SteamAutoReply.installed)', 5000, 'core API');
      await evaluate(cdp, 'window.__sarTest?.resetSent(); window.__multiTest?.resetSent();');
    }

    async function openChatWindow(pathname) {
      const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      const browserCdp = new Cdp(version.webSocketDebuggerUrl);
      await browserCdp.connect();
      let targetId;
      try {
        const created = await browserCdp.send('Target.createTarget', { url: 'about:blank' });
        targetId = created.targetId;
      } finally {
        browserCdp.close();
      }
      if (!targetId) throw new Error('Target.createTarget did not return a target id');
      let target;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        target = list.find((item) => item.id === targetId && item.webSocketDebuggerUrl);
        if (target) break;
        await sleep(100);
      }
      if (!target) throw new Error(`Could not find the new chat window target ${targetId}`);
      const other = new Cdp(target.webSocketDebuggerUrl);
      await other.connect();
      await other.send('Page.enable');
      await other.send('Runtime.enable');
      other.on('Runtime.exceptionThrown', (params) => {
        uncaught.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'unknown exception');
      });
      other.on('Runtime.consoleAPICalled', (params) => {
        const text = (params.args || []).map((arg) => arg.value ?? arg.description ?? '').join(' ');
        if (params.type === 'error' || params.type === 'warning') consoleMessages.push(`${params.type}: ${text}`);
      });
      await other.send('Page.navigate', { url: `http://127.0.0.1:${serverPort}${pathname}?t=${Date.now()}` });
      await waitFor(other, "document.readyState === 'complete' && Boolean(window.__sarTest)", 10000, 'second chat window loaded');
      return other;
    }

    async function setupTarget({ mergeBursts = 'default', cooldownMs = 100, reply = 'Auto reply' } = {}) {
      const includeMerge = mergeBursts !== 'default';
      const mergeExpression = includeMerge ? JSON.stringify(Boolean(mergeBursts)) : 'undefined';
      return evaluate(cdp, `(() => {
        const api = window.__SteamAutoReply;
        const info = api.getChatInfo();
        const target = {
          key: info.key,
          name: info.name,
          enabled: true,
          cooldownMs: ${Number(cooldownMs)},
          rules: [{
            enabled: true,
            trigger: { kind: 'any', mode: 'contains', value: '', ignoreCase: true },
            reply: { kind: 'text', value: ${JSON.stringify(reply)} },
          }],
        };
        const merge = ${mergeExpression};
        if (merge !== undefined) target.mergeBursts = merge;
        return api.setConfig({ version: 1, enabled: true, targets: [target] });
      })()`);
    }

    async function setupRepeatTarget({ value = 'Loop ping', intervalMs = 1000 } = {}) {
      return evaluate(cdp, `(() => {
        const api = window.__SteamAutoReply;
        const info = api.getChatInfo();
        return api.setConfig({
          version: 1,
          enabled: true,
          targets: [{
            key: info.key,
            name: info.name,
            enabled: true,
            cooldownMs: 100,
            mergeBursts: true,
            repeatSend: { kind: 'text', value: ${JSON.stringify(value)}, intervalMs: ${Number(intervalMs)} },
            rules: [],
          }],
        });
      })()`);
    }

    async function clickRepeatToggle() {
      await evaluate(cdp, `(() => {
        const host = document.querySelector('#steam-auto-reply-root');
        const button = host?.shadowRoot?.querySelector('.sar-repeat-toggle');
        if (!button) throw new Error('repeat toggle not found');
        button.click();
      })()`);
    }

    async function getSent() {
      return evaluate(cdp, 'window.__sarTest.getSent()');
    }
    async function addIncoming(text) {
      return evaluate(cdp, `window.__sarTest.addIncoming(${JSON.stringify(text)})`);
    }
    async function getGate() {
      return evaluate(cdp, 'window.__SteamAutoReply.getSendGateState()');
    }
    async function getLogs() {
      return evaluate(cdp, 'window.__SteamAutoReply.getLogs()');
    }

    console.log('--- Scenario A: burst coalescing and opt-out ---');
    await loadFixture('coalesce');
    await injectCore();
    const firstConfig = await setupTarget({ mergeBursts: 'default', cooldownMs: 100 });
    check('default mergeBursts is enabled', firstConfig.targets[0].mergeBursts === true, firstConfig.targets[0]);
    await sleep(150);
    await addIncoming('burst one');
    await addIncoming('burst two');
    await addIncoming('burst three');
    await sleep(2700);
    let sent = await getSent();
    let logs = await getLogs();
    check('three rapid matches produce one reply', sent.length === 1 && sent[0] === 'Auto reply', { sent, logs: logs.slice(-5) });
    check('merged match log is present', logs.some((entry) => String(entry.message || entry.text || '').includes('合并连续 3 条')), logs.slice(-5));
    await sleep(1600);
    sent = await getSent();
    check('no delayed duplicate after burst', sent.length === 1, sent);

    await evaluate(cdp, `(() => {
      const api = window.__SteamAutoReply;
      const config = api.getConfig();
      config.targets[0].mergeBursts = false;
      config.targets[0].cooldownMs = 100;
      api.setConfig(config);
      window.__sarTest.resetSent();
    })()`);
    await sleep(150);
    await addIncoming('single one');
    await addIncoming('single two');
    await addIncoming('single three');
    await sleep(2700);
    sent = await getSent();
    logs = await getLogs();
    check('mergeBursts off produces one reply per match', sent.length === 3 && sent.every((item) => item === 'Auto reply'), { sent, logs: logs.slice(-8) });

    await evaluate(cdp, `(() => {
      const api = window.__SteamAutoReply;
      const config = api.getConfig();
      const makeRule = (enabled, value) => ({
        enabled,
        trigger: { kind: 'any', mode: 'contains', value: '', ignoreCase: true },
        reply: { kind: 'text', value },
      });
      config.targets[0].mergeBursts = false;
      config.targets[0].cooldownMs = 0;
      config.targets[0].rules = [
        makeRule(true, 'Multi A'),
        makeRule(true, 'Multi B'),
        makeRule(false, 'Disabled reply'),
      ];
      api.setConfig(config);
      window.__sarTest.resetSent();
    })()`);
    await sleep(150);
    await addIncoming('multi rule one');
    await sleep(1200);
    sent = await getSent();
    logs = await getLogs();
    check(
      'one message triggers every matching enabled rule',
      sent.length === 2 && sent[0] === 'Multi A' && sent[1] === 'Multi B',
      { sent, logs: logs.slice(-8) },
    );

    await evaluate(cdp, `(() => {
      const api = window.__SteamAutoReply;
      const config = api.getConfig();
      config.targets[0].mergeBursts = true;
      api.setConfig(config);
      window.__sarTest.resetSent();
    })()`);
    await sleep(150);
    await addIncoming('multi burst one');
    await addIncoming('multi burst two');
    await sleep(3000);
    sent = await getSent();
    logs = await getLogs();
    check(
      'merged multi-rule burst sends once per matching rule',
      sent.length === 2 && sent[0] === 'Multi A' && sent[1] === 'Multi B',
      { sent, logs: logs.slice(-8) },
    );

    await evaluate(cdp, `(() => {
      window.__sarTestNativeSetTimeout = window.setTimeout;
      window.setTimeout = (fn, delay, ...args) => window.__sarTestNativeSetTimeout(fn, 5000, ...args);
      window.__sarTest.resetSent();
    })()`);
    await sleep(150);
    await addIncoming('timer throttling check');
    await sleep(4000);
    sent = await getSent();
    logs = await getLogs();
    check(
      'background timer throttling does not stall the auto-reply queue',
      sent.length === 2 && sent[0] === 'Multi A' && sent[1] === 'Multi B',
      { sent, logs: logs.slice(-8) },
    );
    await evaluate(cdp, 'window.setTimeout = window.__sarTestNativeSetTimeout; delete window.__sarTestNativeSetTimeout;');

    console.log('--- Scenario B: send failure, queue clear, gate and automatic recovery ---');
    await loadFixture('gate');
    await evaluate(cdp, `window.__sarTest.addOwnError('Old local failure');`);
    await injectCore();
    let gate = await getGate();
    check('pre-existing old error is ignored', gate.blocked === false, gate);
    await setupTarget({ mergeBursts: false, cooldownMs: 500 });
    await evaluate(cdp, 'window.__sarTest.failNextSends(1); window.__sarTest.resetSent();');
    await sleep(150);
    await addIncoming('gate trigger one');
    await addIncoming('gate trigger two');
    await addIncoming('gate trigger three');
    await sleep(2600);
    sent = await getSent();
    logs = await getLogs();
    gate = await getGate();
    check('failed send stops the remaining queue', sent.length === 1, { sent, gate, logs: logs.slice(-10) });
    check('rate-limit failure starts cooldown', gate.blocked === true && gate.failures === 1, gate);
    check('failure log includes Steam error text', logs.some((entry) => String(entry.message || entry.text || '').includes('您在短时间内发送消息过多')), logs.slice(-10));

    await addIncoming('during cooldown');
    await sleep(2200);
    sent = await getSent();
    check('messages during cooldown are not sent', sent.length === 1, sent);
    gate = await getGate();
    check('cooldown remains active without new sends', gate.blocked === true, gate);

    await evaluate(cdp, `(() => {
      window.__sarTest.failNextSends(0);
      window.__realNow = Date.now;
      Date.now = () => window.__realNow() + 61000;
    })()`);
    await sleep(1400);
    gate = await getGate();
    logs = await getLogs();
    check('cooldown ends automatically after backoff', gate.blocked === false, gate);
    check('cooldown end is logged', logs.some((entry) => String(entry.message || entry.text || '').includes('限流暂停已结束')), logs.slice(-6));
    await addIncoming('after cooldown');
    await sleep(1600);
    sent = await getSent();
    check('auto reply resumes after cooldown', sent.length === 2, { sent, logs: (await getLogs()).slice(-8) });

    console.log('--- Scenario C: error state change with a large message batch ---');
    await loadFixture('attribute-batch');
    await injectCore();
    await setupTarget({ mergeBursts: true, cooldownMs: 100 });
    await sleep(150);
    await addIncoming('initial for reply');
    await sleep(2700);
    sent = await getSent();
    check('initial successful reply sent before batch test', sent.length === 1, sent);
    await evaluate(cdp, `(() => {
      const own = Array.from(document.querySelectorAll('.chatHistory .msg.isCurrentUser'));
      const target = own[own.length - 1];
      if (!target) throw new Error('No own message to mark');
      const alert = document.createElement('div');
      alert.className = 'ChatMessageErrorSendingAlert';
      alert.textContent = '您在短时间内发送消息过多。请稍后再试。';
      target.prepend(alert);
      target.classList.add('ChatMessageErrorSending');
      for (let index = 0; index < 5; index += 1) {
        window.__sarTest.addIncoming('batch noise ' + index);
      }
    })()`);
    await sleep(400);
    gate = await getGate();
    check('error state change is detected even beside five new messages', gate.blocked === true && gate.failures === 1, gate);

    console.log('--- Scenario D: repeated sending, manual stop, rate-limit auto-resume ---');
    await loadFixture('repeat');
    await injectCore();
    await waitFor(
      cdp,
      "Boolean(document.querySelector('#steam-auto-reply-root')?.shadowRoot?.querySelector('.sar-fab'))",
      5000,
      'core UI mounted',
    );
    const repeatConfig = await setupRepeatTarget({ intervalMs: 50 });
    await waitFor(
      cdp,
      "Boolean(document.querySelector('#steam-auto-reply-root')?.shadowRoot?.querySelector('.sar-repeat-toggle'))",
      5000,
      'repeat toggle',
    );
    check(
      'repeat send interval is clamped to the minimum',
      repeatConfig.targets[0].repeatSend.intervalMs === 300,
      repeatConfig.targets[0].repeatSend,
    );
    await evaluate(cdp, 'window.__realNow = Date.now; window.__fakeOffset = 0; Date.now = () => window.__realNow() + window.__fakeOffset;');
    await clickRepeatToggle();
    await waitFor(cdp, 'window.__SteamAutoReply.getRepeatSendStates().some((state) => state.active)', 5000, 'repeat active');
    await waitFor(cdp, 'window.__sarTest.getSent().length === 1', 5000, 'first repeated send');
    await waitFor(cdp, 'window.__SteamAutoReply.getRepeatSendStates()[0]?.sentCount === 1', 5000, 'first repeat completion');
    sent = await getSent();
    check('repeat-only target sends without any auto-reply rules', sent[0] === 'Loop ping', sent);
    await waitFor(
      cdp,
      "document.querySelector('#steam-auto-reply-root').shadowRoot.querySelector('.sar-repeat-toggle').textContent.includes('停止')",
      3000,
      'repeat active button label',
    );
    check('repeat button changes to stop while active', true);

    await evaluate(cdp, 'window.__fakeOffset = 300;');
    await waitFor(cdp, 'window.__sarTest.getSent().length === 2', 5000, 'second repeated send');
    await waitFor(cdp, 'window.__SteamAutoReply.getRepeatSendStates()[0]?.sentCount === 2', 5000, 'second repeat completion');
    sent = await getSent();
    check('repeat sends again after the minimum interval', sent.length === 2 && sent[1] === 'Loop ping', sent);
    let repeatStates = await evaluate(cdp, 'window.__SteamAutoReply.getRepeatSendStates()');
    check('repeat state counts successful sends', repeatStates[0]?.sentCount === 2, repeatStates);

    await clickRepeatToggle();
    await waitFor(cdp, 'window.__SteamAutoReply.getRepeatSendStates().every((state) => !state.active)', 3000, 'repeat stopped manually');
    await evaluate(cdp, 'window.__fakeOffset = 60000;');
    await sleep(1400);
    sent = await getSent();
    check('manual stop prevents further repeated sends', sent.length === 2, sent);

    await evaluate(cdp, 'window.__sarTest.failNextSends(1);');
    await clickRepeatToggle();
    await waitFor(cdp, 'window.__SteamAutoReply.getRepeatSendStates().some((state) => state.active)', 3000, 'repeat restarted');
    await waitFor(cdp, 'window.__SteamAutoReply.getSendGateState().blocked', 5000, 'repeat rate-limit gate');
    repeatStates = await evaluate(cdp, 'window.__SteamAutoReply.getRepeatSendStates()');
    check(
      'Steam rate-limit failure pauses repeated sending without clearing the task',
      repeatStates.some((state) => state.active),
      repeatStates,
    );
    const sentAfterFailure = (await getSent()).length;
    await evaluate(cdp, 'window.__fakeOffset = 124000;');
    await waitFor(cdp, '!window.__SteamAutoReply.getSendGateState().blocked', 5000, 'repeat gate expired');
    await waitFor(cdp, 'window.__sarTest.getSent().length > ' + sentAfterFailure, 5000, 'repeated send resumes after cooldown');
    repeatStates = await evaluate(cdp, 'window.__SteamAutoReply.getRepeatSendStates()');
    const afterCooldown = await getSent();
    check(
      'repeated sending auto-resumes after cooldown without manual restart',
      repeatStates.some((state) => state.active) && afterCooldown.length > sentAfterFailure,
      { repeatStates, afterCooldown, sentAfterFailure },
    );
    await clickRepeatToggle();
    await waitFor(cdp, 'window.__SteamAutoReply.getRepeatSendStates().every((state) => !state.active)', 3000, 'repeat stopped after resume');

    console.log('--- Scenario E: automatic Steam emoji/sticker picker scan ---');
    await loadFixture('picker-scan');
    await injectCore();
    await waitFor(
      cdp,
      "Boolean(document.querySelector('#steam-auto-reply-root')?.shadowRoot?.querySelector('.sar-fab'))",
      5000,
      'picker core UI mounted',
    );
    await evaluate(cdp, `(() => {
      const api = window.__SteamAutoReply;
      const info = api.getChatInfo();
      return api.setConfig({
        version: 1,
        enabled: false,
        targets: [{
          key: info.key,
          name: info.name,
          enabled: true,
          cooldownMs: 0,
          mergeBursts: true,
          repeatSend: { kind: 'emoticon', value: '', intervalMs: 60000 },
          rules: [{
            name: '欢迎语',
            collapsed: false,
            enabled: true,
            trigger: { kind: 'sticker', mode: 'contains', value: '', ignoreCase: true },
            reply: { kind: 'emoticon', value: '' },
          }],
        }],
      });
    })()`);
    await waitFor(
      cdp,
      "document.querySelector('#steam-auto-reply-root')?.shadowRoot?.querySelectorAll('[data-action=\"open-picker\"]').length === 3",
      5000,
      'picker buttons',
    );
    await evaluate(cdp, `(() => {
      const shadow = document.querySelector('#steam-auto-reply-root').shadowRoot;
      const input = shadow.querySelector('.sar-rule-name');
      input.value = '订单通知';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      shadow.querySelector('.sar-rule-collapse').click();
    })()`);
    let ruleUi = await evaluate(cdp, `(() => {
      const shadow = document.querySelector('#steam-auto-reply-root').shadowRoot;
      const rule = window.__SteamAutoReply.getConfig().targets[0].rules[0];
      return {
        name: rule.name,
        collapsed: rule.collapsed,
        bodyHidden: shadow.querySelector('.sar-rule-body').hidden,
        cardCollapsed: shadow.querySelector('.sar-rule').classList.contains('sar-rule-collapsed'),
      };
    })()`);
    check('rule names can be edited and are saved', ruleUi.name === '订单通知', ruleUi);
    check('rule cards can be collapsed', ruleUi.collapsed === true && ruleUi.bodyHidden === true && ruleUi.cardCollapsed === true, ruleUi);
    await evaluate(cdp, `document.querySelector('#steam-auto-reply-root').shadowRoot.querySelector('.sar-rule-collapse').click()`);
    await waitFor(cdp, "!document.querySelector('#steam-auto-reply-root').shadowRoot.querySelector('.sar-rule-body').hidden", 3000, 'rule expanded');
    ruleUi = await evaluate(cdp, `(() => {
      const rule = window.__SteamAutoReply.getConfig().targets[0].rules[0];
      return { collapsed: rule.collapsed, bodyHidden: document.querySelector('#steam-auto-reply-root').shadowRoot.querySelector('.sar-rule-body').hidden };
    })()`);
    check('rule cards can be expanded again', ruleUi.collapsed === false && ruleUi.bodyHidden === false, ruleUi);

    await evaluate(cdp, `document.querySelector('#steam-auto-reply-root').shadowRoot.querySelector('[data-action="toggle-repeat-collapse"]').click()`);
    let repeatUi = await evaluate(cdp, `(() => {
      const shadow = document.querySelector('#steam-auto-reply-root').shadowRoot;
      const repeat = window.__SteamAutoReply.getConfig().targets[0].repeatSend;
      return {
        collapsed: repeat.collapsed,
        bodyHidden: shadow.querySelector('.sar-repeat-body').hidden,
        sectionCollapsed: shadow.querySelector('.sar-repeat').classList.contains('sar-repeat-collapsed'),
        togglePresent: Boolean(shadow.querySelector('.sar-repeat-toggle')),
      };
    })()`);
    check(
      'continuous-send section can be collapsed',
      repeatUi.collapsed === true && repeatUi.bodyHidden === true &&
        repeatUi.sectionCollapsed === true && repeatUi.togglePresent === true,
      repeatUi,
    );
    await evaluate(cdp, `document.querySelector('#steam-auto-reply-root').shadowRoot.querySelector('[data-action="toggle-repeat-collapse"]').click()`);
    await waitFor(cdp, "!document.querySelector('#steam-auto-reply-root').shadowRoot.querySelector('.sar-repeat-body').hidden", 3000, 'repeat section expanded');
    repeatUi = await evaluate(cdp, `(() => {
      const repeat = window.__SteamAutoReply.getConfig().targets[0].repeatSend;
      return {
        collapsed: repeat.collapsed,
        bodyHidden: document.querySelector('#steam-auto-reply-root').shadowRoot.querySelector('.sar-repeat-body').hidden,
      };
    })()`);
    check('continuous-send section can be expanded again', repeatUi.collapsed === false && repeatUi.bodyHidden === false, repeatUi);

    await evaluate(cdp, `document.querySelector('#steam-auto-reply-root').shadowRoot.querySelector('[data-action="toggle-target-collapse"]').click()`);
    let targetUi = await evaluate(cdp, `(() => {
      const shadow = document.querySelector('#steam-auto-reply-root').shadowRoot;
      const target = window.__SteamAutoReply.getConfig().targets[0];
      return {
        collapsed: target.collapsed,
        bodyHidden: shadow.querySelector('.sar-target-body').hidden,
        cardCollapsed: shadow.querySelector('.sar-target').classList.contains('sar-target-collapsed'),
        headerVisible: Boolean(shadow.querySelector('.sar-target-head')),
        deletePresent: Boolean(shadow.querySelector('.sar-target-head .sar-btn-danger')),
      };
    })()`);
    check(
      'conversation object cards can be collapsed',
      targetUi.collapsed === true && targetUi.bodyHidden === true &&
        targetUi.cardCollapsed === true && targetUi.headerVisible === true && targetUi.deletePresent === true,
      targetUi,
    );
    await evaluate(cdp, `document.querySelector('#steam-auto-reply-root').shadowRoot.querySelector('[data-action="toggle-target-collapse"]').click()`);
    await waitFor(cdp, "!document.querySelector('#steam-auto-reply-root').shadowRoot.querySelector('.sar-target-body').hidden", 3000, 'target expanded');
    targetUi = await evaluate(cdp, `(() => {
      const target = window.__SteamAutoReply.getConfig().targets[0];
      return {
        collapsed: target.collapsed,
        bodyHidden: document.querySelector('#steam-auto-reply-root').shadowRoot.querySelector('.sar-target-body').hidden,
      };
    })()`);
    check('conversation object cards can be expanded again', targetUi.collapsed === false && targetUi.bodyHidden === false, targetUi);

    await evaluate(cdp, `document.querySelector('#steam-auto-reply-root').shadowRoot.querySelector('[data-action="open-picker"][data-scope="reply"]').click()`);
    await waitFor(
      cdp,
      `(() => {
        const shadow = document.querySelector('#steam-auto-reply-root')?.shadowRoot;
        const modal = shadow?.querySelector('[data-ref="picker-modal"]');
        const scan = shadow?.querySelector('[data-ref="picker-rescan"]');
        return Boolean(modal && !modal.hidden && scan && !scan.disabled && shadow.querySelectorAll('.sar-picker-item').length === 2);
      })()`,
      8000,
      'picker auto-scan emoticons',
    );
    let pickerInfo = await evaluate(cdp, `(() => {
      const shadow = document.querySelector('#steam-auto-reply-root').shadowRoot;
      return {
        itemTexts: Array.from(shadow.querySelectorAll('.sar-picker-item span')).map((item) => item.textContent),
        title: shadow.querySelector('[data-ref="picker-title"]').textContent,
        note: shadow.querySelector('.sar-picker-note')?.textContent || '',
        steamPanelHidden: document.querySelector('#emojiPanel').hidden,
      };
    })()`);
    check(
      'picker auto-scan loads the Steam emoticon tab',
      pickerInfo.itemTexts.includes(':TestEmoticonA:') && pickerInfo.itemTexts.includes(':TestEmoticonB:'),
      pickerInfo,
    );
    check('picker closes the Steam emoji panel after scanning', pickerInfo.steamPanelHidden === true, pickerInfo);

    await evaluate(cdp, `document.querySelector('#steam-auto-reply-root').shadowRoot.querySelector('.sar-modal-box [data-action="picker-close"]').click()`);
    await waitFor(cdp, "document.querySelector('#steam-auto-reply-root').shadowRoot.querySelector('[data-ref=\"picker-modal\"]').hidden", 2000, 'picker closed');
    await evaluate(cdp, `document.querySelector('#steam-auto-reply-root').shadowRoot.querySelector('[data-action="open-picker"][data-scope="trigger"]').click()`);
    await waitFor(
      cdp,
      `(() => {
        const shadow = document.querySelector('#steam-auto-reply-root')?.shadowRoot;
        const modal = shadow?.querySelector('[data-ref="picker-modal"]');
        return Boolean(modal && !modal.hidden && shadow.querySelectorAll('.sar-picker-item').length === 2);
      })()`,
      3000,
      'cached sticker picker',
    );
    await sleep(300);
    pickerInfo = await evaluate(cdp, `(() => {
      const shadow = document.querySelector('#steam-auto-reply-root').shadowRoot;
      return {
        itemTexts: Array.from(shadow.querySelectorAll('.sar-picker-item span')).map((item) => item.textContent),
        title: shadow.querySelector('[data-ref="picker-title"]').textContent,
        steamPanelHidden: document.querySelector('#emojiPanel').hidden,
        scanningText: Array.from(shadow.querySelectorAll('.sar-picker-note')).some((note) => /正在自动/.test(note.textContent)),
      };
    })()`);
    check(
      'picker auto-scan caches the Steam sticker tab',
      pickerInfo.itemTexts.includes('TestStickerA') && pickerInfo.itemTexts.includes('TestStickerB'),
      pickerInfo,
    );
    check(
      'cached picker does not reopen the Steam emoji panel',
      pickerInfo.steamPanelHidden === true && pickerInfo.scanningText === false,
      pickerInfo,
    );
    await evaluate(cdp, `document.querySelector('#steam-auto-reply-root').shadowRoot.querySelector('.sar-modal-box [data-action="picker-close"]').click()`);
    await waitFor(cdp, "document.querySelector('#steam-auto-reply-root').shadowRoot.querySelector('[data-ref=\"picker-modal\"]').hidden", 2000, 'picker closed after cache check');

    await evaluate(cdp, `document.querySelector('#steam-auto-reply-root').shadowRoot.querySelector('[data-action="open-picker"][data-scope="repeat"]').click()`);
    await waitFor(
      cdp,
      `(() => {
        const shadow = document.querySelector('#steam-auto-reply-root')?.shadowRoot;
        const modal = shadow?.querySelector('[data-ref="picker-modal"]');
        return Boolean(modal && !modal.hidden && shadow.querySelectorAll('.sar-picker-item').length === 2);
      })()`,
      3000,
      'repeat content picker',
    );
    await evaluate(cdp, `(() => {
      const shadow = document.querySelector('#steam-auto-reply-root').shadowRoot;
      const item = Array.from(shadow.querySelectorAll('.sar-picker-item')).find((button) => button.title === 'TestEmoticonA');
      if (!item) throw new Error('repeat picker item not found');
      item.click();
    })()`);
    await waitFor(
      cdp,
      "window.__SteamAutoReply.getConfig().targets[0].repeatSend.value === 'TestEmoticonA'",
      3000,
      'repeat picker applied',
    );
    const repeatPicker = await evaluate(cdp, `(() => {
      const shadow = document.querySelector('#steam-auto-reply-root').shadowRoot;
      const input = shadow.querySelector('[data-model="repeat"][data-field="value"]');
      return {
        value: window.__SteamAutoReply.getConfig().targets[0].repeatSend.value,
        uiValue: input ? input.value : null,
        modalHidden: shadow.querySelector('[data-ref="picker-modal"]').hidden,
      };
    })()`);
    check(
      'continuous-send emoticon picker fills the repeat content field',
      repeatPicker.value === 'TestEmoticonA' && repeatPicker.uiValue === 'TestEmoticonA' && repeatPicker.modalHidden === true,
      repeatPicker,
    );

    console.log('--- Scenario F: continuous sending across chat tabs and background auto-resume ---');
    await loadFixture('background-tabs', '/fixture-multitab');
    await injectCore();
    await waitFor(
      cdp,
      "Boolean(document.querySelector('#steam-auto-reply-root')?.shadowRoot?.querySelector('.sar-fab'))",
      5000,
      'background core UI mounted',
    );
    const backgroundConfig = await evaluate(cdp, `(() => {
      const api = window.__SteamAutoReply;
      const info = api.getChatInfo();
      return api.setConfig({
        version: 1,
        enabled: true,
        targets: [{
          key: info.key,
          name: info.name,
          enabled: true,
          cooldownMs: 0,
          mergeBursts: true,
          repeatSend: { kind: 'text', value: 'Background ping', intervalMs: 300 },
          rules: [],
        }],
      });
    })()`);
    check(
      'background test target is the initially active chat',
      backgroundConfig.targets[0]?.name === 'Friend A' && backgroundConfig.targets[0]?.key === 'name:Friend A',
      backgroundConfig.targets[0],
    );
    await waitFor(
      cdp,
      "Boolean(document.querySelector('#steam-auto-reply-root')?.shadowRoot?.querySelector('.sar-repeat-toggle'))",
      5000,
      'background repeat toggle',
    );
    await evaluate(cdp, 'window.__realNow = Date.now; window.__fakeOffset = 0; Date.now = () => window.__realNow() + window.__fakeOffset;');
    await clickRepeatToggle();
    await waitFor(cdp, 'window.__SteamAutoReply.getRepeatSendStates().some((state) => state.active)', 5000, 'background repeat active');
    await waitFor(cdp, 'window.__multiTest.getSent().length === 1', 5000, 'first background-test send');
    let multiSent = await evaluate(cdp, 'window.__multiTest.getSent()');
    check(
      'repeat send uses the target chat composer',
      multiSent.length === 1 && multiSent[0].chat === 'a' && multiSent[0].text === 'Background ping',
      multiSent,
    );

    await evaluate(cdp, "window.__multiTest.activate('b');");
    await waitFor(cdp, "window.__SteamAutoReply.getChatInfo().name === 'Friend B'", 3000, 'active chat switched to Friend B');
    await evaluate(cdp, 'window.__fakeOffset = 300;');
    await waitFor(cdp, 'window.__multiTest.getSent().length >= 2', 5000, 'background repeat after chat switch');
    multiSent = await evaluate(cdp, 'window.__multiTest.getSent()');
    const backgroundRepeatState = await evaluate(cdp, 'window.__SteamAutoReply.getRepeatSendStates()[0]');
    check(
      'continuous send continues in the hidden target tab after switching chats',
      multiSent.some((item) => item.chat === 'a' && item.text === 'Background ping') &&
        !multiSent.some((item) => item.chat === 'b' && item.text === 'Background ping') &&
        backgroundRepeatState?.active === true,
      { multiSent, backgroundRepeatState },
    );

    await evaluate(cdp, "window.__multiTest.failNextSends('a', 1); window.__fakeOffset = 600;");
    await waitFor(cdp, 'window.__SteamAutoReply.getSendGateState().blocked', 5000, 'background failure gate');
    const backgroundFailure = await evaluate(cdp, `(() => ({
      gate: window.__SteamAutoReply.getSendGateState(),
      repeat: window.__SteamAutoReply.getRepeatSendStates()[0],
      sent: window.__multiTest.getSent().length,
      activeChat: window.__SteamAutoReply.getChatInfo().name,
    }))()`);
    check(
      'Steam failure in a hidden target pauses the repeat task',
      backgroundFailure.gate.blocked === true &&
        backgroundFailure.repeat?.active === true &&
        backgroundFailure.activeChat === 'Friend B',
      backgroundFailure,
    );
    await evaluate(cdp, 'window.__fakeOffset += 61000;');
    await waitFor(cdp, '!window.__SteamAutoReply.getSendGateState().blocked', 5000, 'background gate expired');
    await waitFor(cdp, 'window.__multiTest.getSent().length > ' + backgroundFailure.sent, 5000, 'background repeat resumed');
    multiSent = await evaluate(cdp, 'window.__multiTest.getSent()');
    const backgroundResumedState = await evaluate(cdp, 'window.__SteamAutoReply.getRepeatSendStates()[0]');
    check(
      'hidden-tab continuous sending auto-resumes after cooldown',
      backgroundResumedState?.active === true &&
        multiSent.length > backgroundFailure.sent &&
        multiSent.some((item) => item.chat === 'a' && item.text === 'Background ping'),
      { multiSent, backgroundResumedState, backgroundFailure },
    );
    await clickRepeatToggle();
    await waitFor(cdp, 'window.__SteamAutoReply.getRepeatSendStates().every((state) => !state.active)', 3000, 'background repeat stopped');

    const hiddenStartBefore = (await evaluate(cdp, 'window.__multiTest.getSent()')).length;
    await clickRepeatToggle();
    await waitFor(cdp, 'window.__SteamAutoReply.getRepeatSendStates().some((state) => state.active)', 3000, 'background target started while inactive');
    await waitFor(cdp, 'window.__multiTest.getSent().length > ' + hiddenStartBefore, 5000, 'send from inactive target after start');
    multiSent = await evaluate(cdp, 'window.__multiTest.getSent()');
    check(
      'a background target can be started while another chat is active',
      multiSent.length > hiddenStartBefore &&
        multiSent.slice(hiddenStartBefore).some((item) => item.chat === 'a' && item.text === 'Background ping') &&
        (await evaluate(cdp, 'window.__SteamAutoReply.getChatInfo().name')) === 'Friend B',
      { multiSent, hiddenStartBefore },
    );
    await clickRepeatToggle();
    await waitFor(cdp, 'window.__SteamAutoReply.getRepeatSendStates().every((state) => !state.active)', 3000, 'background target stopped after hidden start');

    console.log('--- Scenario G: auto-reply across background chat tabs ---');
    await loadFixture('multi-auto', '/fixture-multitab');
    await injectCore();
    await waitFor(
      cdp,
      "Boolean(document.querySelector('#steam-auto-reply-root')?.shadowRoot?.querySelector('.sar-fab'))",
      5000,
      'multi-auto core UI mounted',
    );
    const multiAutoTargets = await evaluate(cdp, `(() => {
      const anyRule = (reply) => [{
        enabled: true,
        trigger: { kind: 'any', mode: 'contains', value: '', ignoreCase: true },
        reply: { kind: 'text', value: reply },
      }];
      return window.__SteamAutoReply.setConfig({
        version: 1,
        enabled: true,
        targets: [
          {
            key: 'name:Friend A',
            name: 'Friend A',
            enabled: true,
            cooldownMs: 0,
            mergeBursts: true,
            rules: anyRule('Reply A'),
          },
          {
            key: 'name:Friend B',
            name: 'Friend B',
            enabled: true,
            cooldownMs: 0,
            mergeBursts: true,
            rules: anyRule('Reply B'),
          },
        ],
      });
    })()`);
    await waitFor(
      cdp,
      "(() => { const held = window.__SteamAutoReply.getLeadershipState().heldKeys; return held.includes('name:Friend A') && held.includes('name:Friend B'); })()",
      5000,
      'both open chat tabs monitored',
    );
    let multiAutoHeld = await evaluate(cdp, 'window.__SteamAutoReply.getLeadershipState().heldKeys');
    check(
      'both open chat tabs are monitored',
      multiAutoTargets.targets.length === 2 &&
        multiAutoHeld.includes('name:Friend A') && multiAutoHeld.includes('name:Friend B'),
      { multiAutoTargets, multiAutoHeld },
    );
    await sleep(1800);
    let multiAutoSent = await evaluate(cdp, 'window.__multiTest.getSent()');
    check(
      'opening multiple chat tabs does not reply to existing history',
      multiAutoSent.length === 0,
      multiAutoSent,
    );

    await evaluate(cdp, "window.__multiTest.addIncoming('b', 'background auto question');");
    await waitFor(
      cdp,
      "window.__multiTest.getSent().some((item) => item.chat === 'b' && item.text === 'Reply B')",
      6000,
      'background auto reply to hidden tab',
    );
    multiAutoSent = await evaluate(cdp, 'window.__multiTest.getSent()');
    let multiAutoActive = await evaluate(cdp, 'window.__SteamAutoReply.getChatInfo().name');
    check(
      'a background chat tab auto-replies while another tab is active',
      multiAutoSent.some((item) => item.chat === 'b' && item.text === 'Reply B') &&
        !multiAutoSent.some((item) => item.chat === 'a') &&
        multiAutoActive === 'Friend A',
      { multiAutoSent, multiAutoActive },
    );

    await evaluate(cdp, "window.__multiTest.activate('b');");
    await waitFor(cdp, "window.__SteamAutoReply.getChatInfo().name === 'Friend B'", 3000, 'active chat switched to Friend B');
    await evaluate(cdp, "window.__multiTest.addIncoming('a', 'background after switching question');");
    await waitFor(
      cdp,
      "window.__multiTest.getSent().some((item) => item.chat === 'a' && item.text === 'Reply A')",
      6000,
      'background auto reply after switching tabs',
    );
    multiAutoSent = await evaluate(cdp, 'window.__multiTest.getSent()');
    multiAutoActive = await evaluate(cdp, 'window.__SteamAutoReply.getChatInfo().name');
    check(
      'switching tabs keeps the hidden chat monitored',
      multiAutoSent.some((item) => item.chat === 'a' && item.text === 'Reply A') && multiAutoActive === 'Friend B',
      { multiAutoSent, multiAutoActive },
    );

    await evaluate(cdp, 'window.__realNow = Date.now; window.__fakeOffset = 0; Date.now = () => window.__realNow() + window.__fakeOffset;');
    await evaluate(cdp, "window.__multiTest.failNextSends('a', 1); window.__multiTest.addIncoming('a', 'background rate limit test');");
    await waitFor(cdp, 'window.__SteamAutoReply.getSendGateState().blocked', 6000, 'background auto-reply failure gate');
    const backgroundAutoGate = await evaluate(cdp, 'window.__SteamAutoReply.getSendGateState()');
    check(
      'background auto-reply send failure starts the Steam cooldown',
      backgroundAutoGate.blocked === true,
      backgroundAutoGate,
    );

    console.log('--- Scenario H: multiple independent chat windows and config sync ---');
    await loadFixture('multi-window-a');
    await injectCore();
    const otherCdp = await openChatWindow('/fixture-other');
    await evaluate(otherCdp, CORE);
    await waitFor(otherCdp, 'Boolean(window.__SteamAutoReply?.installed)', 5000, 'second window core API');
    await waitFor(
      otherCdp,
      "Boolean(document.querySelector('#steam-auto-reply-root')?.shadowRoot?.querySelector('.sar-fab'))",
      5000,
      'second window UI',
    );
    await evaluate(otherCdp, 'window.__sarTest?.resetSent();');
    const chatA = await evaluate(cdp, 'window.__SteamAutoReply.getChatInfo()');
    const chatB = await evaluate(otherCdp, 'window.__SteamAutoReply.getChatInfo()');
    const windowConfig = await evaluate(cdp, `(() => {
      const anyRule = (reply) => [{
        enabled: true,
        trigger: { kind: 'any', mode: 'contains', value: '', ignoreCase: true },
        reply: { kind: 'text', value: reply },
      }];
      return window.__SteamAutoReply.setConfig({
        version: 1,
        enabled: true,
        targets: [
          {
            key: ${JSON.stringify(chatA.key)},
            name: ${JSON.stringify(chatA.name)},
            enabled: true,
            cooldownMs: 0,
            mergeBursts: true,
            rules: anyRule('Reply A'),
          },
          {
            key: ${JSON.stringify(chatB.key)},
            name: ${JSON.stringify(chatB.name)},
            enabled: true,
            cooldownMs: 0,
            mergeBursts: true,
            rules: anyRule('Reply B'),
          },
        ],
      });
    })()`);
    await waitFor(
      otherCdp,
      "(() => { const cfg = window.__SteamAutoReply.getConfig(); return cfg.enabled === true && cfg.targets.length === 2; })()",
      5000,
      'config synced to second window',
    );
    const syncedWindowConfig = await evaluate(otherCdp, 'window.__SteamAutoReply.getConfig()');
    check(
      'configuration changes sync to another chat window',
      windowConfig.targets.length === 2 &&
        syncedWindowConfig.targets.length === 2 &&
        syncedWindowConfig.targets.some((target) => target.key === chatA.key) &&
        syncedWindowConfig.targets.some((target) => target.key === chatB.key),
      { chatA, chatB, windowConfig, syncedWindowConfig },
    );
    await waitFor(
      otherCdp,
      `window.__SteamAutoReply.getLeadershipState().heldKeys.includes(${JSON.stringify(chatB.key)})`,
      5000,
      'second window target lock',
    );
    await waitFor(
      cdp,
      `window.__SteamAutoReply.getLeadershipState().heldKeys.includes(${JSON.stringify(chatA.key)})`,
      5000,
      'first window target lock',
    );
    await cdp.send('Page.bringToFront');
    await evaluate(otherCdp, "window.__sarTest.addIncoming('second window question');");
    await waitFor(otherCdp, "window.__sarTest.getSent().some((text) => text === 'Reply B')", 6000, 'second window auto reply');
    const secondWindowSent = await evaluate(otherCdp, 'window.__sarTest.getSent()');
    check(
      'a second chat window auto-replies while the first window is in front',
      secondWindowSent.includes('Reply B') && !secondWindowSent.includes('Reply A'),
      { secondWindowSent, chatB },
    );
    await otherCdp.send('Page.bringToFront');
    await evaluate(cdp, "window.__sarTest.addIncoming('first window question');");
    await waitFor(cdp, "window.__sarTest.getSent().some((text) => text === 'Reply A')", 6000, 'first window auto reply');
    const firstWindowSent = await evaluate(cdp, 'window.__sarTest.getSent()');
    check(
      'the first chat window auto-replies while the second window is in front',
      firstWindowSent.includes('Reply A') && !firstWindowSent.includes('Reply B'),
      { firstWindowSent, chatA },
    );

    check('no uncaught page exceptions', uncaught.length === 0, uncaught.slice(-5));
    check('no unexpected console errors', consoleMessages.length === 0, consoleMessages.slice(-5));

    console.log(`\n${checks.filter((item) => item.passed).length}/${checks.length} checks passed.`);
    if (failures.length) {
      console.log('FAILURES:', JSON.stringify(failures, null, 2));
      process.exitCode = 1;
    }
  } finally {
    try { cdp?.close(); } catch {}
    try { browser.kill(); } catch {}
    try { server.closeAllConnections?.(); } catch {}
    try { server.close(); } catch {}
    await sleep(500);
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
}

main().then(() => {
  // Chromium 在部分 Windows 环境关闭后仍会留下句柄；测试结果已输出，显式结束进程。
  const code = process.exitCode || 0;
  setTimeout(() => process.exit(code), 100);
}, (error) => {
  console.error(error);
  process.exit(1);
});
