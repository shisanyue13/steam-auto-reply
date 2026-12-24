// ==UserScript==
// @name         Steam 聊天自动回复
// @namespace    steam-auto-reply.local
// @version      1.4.8
// @description  监听 Steam 聊天中收到的文本、表情、贴纸，命中规则后自动回复；支持同时监听多个已打开的聊天标签页/聊天窗口（含后台标签页）、多规则同时触发、对话对象/规则/持续发送折叠、后台持续发送和后台计时器防护
// @match        https://steamcommunity.com/chat*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  const VERSION = '1.4.8';
  const GLOBAL_KEY = '__SteamAutoReply';
  const CONFIG_KEY = 'steamAutoReply.config.v1';
  const LOGS_KEY = 'steamAutoReply.logs.v1';
  const MAX_LOGS = 100;
  const MAX_QUEUE = 30;
  const DEFAULT_COOLDOWN_MS = 2000;
  const HISTORY_POLL_MS = 1000;
  const BURST_QUIET_MS = 1500;
  const SEND_FAILURE_BACKOFF_BASE_MS = 60000;
  const SEND_FAILURE_BACKOFF_MAX_MS = 15 * 60 * 1000;
  const SEND_FAILURE_FORGET_MS = 10 * 60 * 1000;
  const REPEAT_MIN_INTERVAL_MS = 300;
  const REPEAT_FAST_TICK_MS = 100;
  const REPEAT_DEFAULT_INTERVAL_MS = 60000;
  const REPEAT_MAX_INTERVAL_MS = 24 * 60 * 60 * 1000;
  const REPEAT_SUMMARY_INTERVAL_MS = 5 * 60 * 1000;

  if (window[GLOBAL_KEY] && window[GLOBAL_KEY].installed) return;

  // ---------------------------------------------------------------------------
  // 小工具
  // ---------------------------------------------------------------------------

  // 隐藏/最小化的 Steam 聊天窗口里，Chromium 会把页面 setTimeout 的短延时放大到
  // 秒级甚至更久；发送队列的轮询和连发静默窗口都依赖短延时。这里用一个专用
  // Worker 提供计时器（不可用时回退到页面计时器），避免后台窗口的发送流程卡住。
  function createThrottleSafeSleep() {
    let worker = null;
    let workerUrl = '';
    let workerDisabled = false;
    let nextId = 0;
    const pending = new Map();

    function stopWorker() {
      if (!worker) return;
      const current = worker;
      worker = null;
      try { current.terminate(); } catch (error) {}
      if (workerUrl) {
        try { URL.revokeObjectURL(workerUrl); } catch (error) {}
        workerUrl = '';
      }
      for (const resolve of pending.values()) {
        try { resolve(); } catch (error) {}
      }
      pending.clear();
    }

    function ensureWorker() {
      if (worker) return worker;
      if (workerDisabled) return null;
      try {
        if (typeof Worker !== 'function' || typeof Blob !== 'function' ||
            typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
          return null;
        }
        const source = 'self.onmessage=function(event){var data=event.data||{};setTimeout(function(){self.postMessage({id:data.id});},Math.max(0,Number(data.ms)||0));};';
        workerUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
        const created = new Worker(workerUrl);
        created.onmessage = (event) => {
          const payload = event.data;
          if (!payload || payload.id === undefined) return;
          const resolve = pending.get(payload.id);
          if (resolve) {
            pending.delete(payload.id);
            resolve();
          }
        };
        created.onerror = () => {
          workerDisabled = true;
          stopWorker();
        };
        worker = created;
        return worker;
      } catch (error) {
        workerDisabled = true;
        stopWorker();
        return null;
      }
    }

    return function sleep(ms) {
      const duration = Math.max(0, Number(ms) || 0);
      const active = ensureWorker();
      if (!active) return new Promise((resolve) => setTimeout(resolve, duration));
      const id = ++nextId;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        try {
          active.postMessage({ id, ms: duration });
        } catch (error) {
          pending.delete(id);
          workerDisabled = true;
          stopWorker();
          setTimeout(resolve, duration);
        }
      });
    };
  }

  const sleep = createThrottleSafeSleep();
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const $page = (selector, root = document) => root.querySelector(selector);
  const $$page = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  function uid(prefix) {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
  }

  function truncate(value, max) {
    const text = String(value ?? '');
    return text.length > max ? `${text.slice(0, max)}…` : text;
  }

  function readJson(key, fallback) {
    try {
      const raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (error) {
      return fallback;
    }
  }

  function writeJson(key, value) {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch (error) {
      // 本地存储被禁用或已满时忽略，功能仍可运行，只是不会持久保存。
    }
  }

  function safeDecode(value) {
    try {
      return decodeURIComponent(value);
    } catch (error) {
      return value;
    }
  }

  function cleanEmoticonName(value) {
    return String(value ?? '').trim().replace(/^:+/, '').replace(/:+$/, '').trim();
  }

  function cleanStickerType(value) {
    return String(value ?? '').trim().replace(/^\/sticker\s+/i, '').trim();
  }

  function isValidReplyKind(value) {
    return value === 'text' || value === 'emoticon' || value === 'sticker';
  }

  function isValidTriggerKind(value) {
    return value === 'text' || value === 'emoticon' || value === 'sticker' || value === 'any';
  }

  // ---------------------------------------------------------------------------
  // 配置
  // ---------------------------------------------------------------------------

  function createRule() {
    return normalizeRule({});
  }

  function normalizeRule(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const trigger = source.trigger && typeof source.trigger === 'object' ? source.trigger : {};
    const reply = source.reply && typeof source.reply === 'object' ? source.reply : {};
    return {
      id: typeof source.id === 'string' && source.id ? source.id : uid('rule'),
      name: typeof source.name === 'string' ? source.name.slice(0, 120) : '',
      collapsed: source.collapsed === true,
      enabled: source.enabled !== false,
      trigger: {
        kind: isValidTriggerKind(trigger.kind) ? trigger.kind : 'text',
        mode: trigger.mode === 'equals' ? 'equals' : 'contains',
        value: typeof trigger.value === 'string' ? trigger.value : '',
        ignoreCase: trigger.ignoreCase !== false,
      },
      reply: {
        kind: isValidReplyKind(reply.kind) ? reply.kind : 'text',
        value: typeof reply.value === 'string' ? reply.value : '',
      },
    };
  }

  function normalizeRepeatSend(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const interval = Number(source.intervalMs);
    return {
      kind: isValidReplyKind(source.kind) ? source.kind : 'text',
      value: typeof source.value === 'string' ? source.value : '',
      intervalMs: Number.isFinite(interval)
        ? Math.round(clamp(interval, REPEAT_MIN_INTERVAL_MS, REPEAT_MAX_INTERVAL_MS))
        : REPEAT_DEFAULT_INTERVAL_MS,
      collapsed: source.collapsed === true,
    };
  }

  function normalizeTarget(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const name = typeof source.name === 'string' ? source.name : '';
    const key = typeof source.key === 'string' && source.key ? source.key : `name:${name}`;
    const cooldown = Number(source.cooldownMs);
    return {
      id: typeof source.id === 'string' && source.id ? source.id : uid('target'),
      key,
      name,
      enabled: source.enabled !== false,
      cooldownMs: Number.isFinite(cooldown) ? clamp(cooldown, 0, 60000) : DEFAULT_COOLDOWN_MS,
      mergeBursts: source.mergeBursts !== false,
      collapsed: source.collapsed === true,
      repeatSend: normalizeRepeatSend(source.repeatSend),
      rules: Array.isArray(source.rules) ? source.rules.slice(0, 100).map(normalizeRule) : [],
    };
  }

  function normalizeConfig(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const targets = [];
    const seenKeys = new Set();
    if (Array.isArray(source.targets)) {
      for (const item of source.targets.slice(0, 100)) {
        const target = normalizeTarget(item);
        if (seenKeys.has(target.key)) continue;
        seenKeys.add(target.key);
        targets.push(target);
      }
    }
    return {
      version: 1,
      enabled: source.enabled === true,
      targets,
    };
  }

  let config = normalizeConfig(readJson(CONFIG_KEY, {}));
  let saveTimer = null;

  function saveConfigNow() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    writeJson(CONFIG_KEY, config);
    try {
      ensureMonitoring();
    } catch (error) {
      console.warn('[SteamAutoReply] 更新监听目标时出错', error);
    }
  }

  function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      writeJson(CONFIG_KEY, config);
    }, 250);
  }

  function findTargetById(id) {
    return config.targets.find((target) => target.id === id) || null;
  }

  function findTargetByKey(key) {
    return config.targets.find((target) => target.key === key) || null;
  }

  // ---------------------------------------------------------------------------
  // 日志
  // ---------------------------------------------------------------------------

  function loadLogs() {
    const raw = readJson(LOGS_KEY, []);
    if (!Array.isArray(raw)) return [];
    const allowed = new Set(['info', 'match', 'ok', 'warn', 'error']);
    return raw
      .filter((entry) => entry && typeof entry.text === 'string')
      .slice(-MAX_LOGS)
      .map((entry) => ({
        t: Number(entry.t) || Date.now(),
        status: allowed.has(entry.status) ? entry.status : 'info',
        text: truncate(entry.text, 1000),
      }));
  }

  let logs = loadLogs();
  let logSaveTimer = null;
  let logRenderTimer = null;

  function addLog(status, text) {
    logs.push({ t: Date.now(), status, text: truncate(text, 1000) });
    if (logs.length > MAX_LOGS) logs.splice(0, logs.length - MAX_LOGS);
    if (logSaveTimer) clearTimeout(logSaveTimer);
    logSaveTimer = setTimeout(() => {
      logSaveTimer = null;
      writeJson(LOGS_KEY, logs);
    }, 400);
    if (!logRenderTimer) {
      logRenderTimer = setTimeout(() => {
        logRenderTimer = null;
        renderLogs();
      }, 80);
    }
  }

  function clearLogs() {
    logs = [];
    writeJson(LOGS_KEY, logs);
    renderLogs();
  }

  // ---------------------------------------------------------------------------
  // 当前聊天识别
  // ---------------------------------------------------------------------------

  function isStyleVisible(element) {
    for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  }

  function getActiveHistory() {
    const histories = $$page('.chatHistory');
    if (!histories.length) return null;
    const visible = histories.filter((history) => isStyleVisible(history));
    if (!visible.length) return null;
    if (visible.length === 1) return visible[0];

    // 理论上只会有一个可见的聊天记录面板；万一出现多个，取可见面积最大的那个。
    let best = null;
    let bestScore = -1;
    for (const history of visible) {
      const rect = history.getBoundingClientRect();
      const score = Math.max(0, rect.width) * Math.max(0, rect.height);
      if (score >= bestScore) {
        best = history;
        bestScore = score;
      }
    }
    return best;
  }

  function getTabEntries() {
    const tabs = $page('.ChatTabs');
    if (!tabs) return [];
    const entries = [];
    const seen = new Set();

    for (const button of tabs.querySelectorAll('[role="button"]')) {
      const holder = button.querySelector('.labelHolder');
      const raw = ((holder || button).innerText || '').trim();
      const name = raw.split('\n').map((line) => line.trim()).find(Boolean) || '';
      if (!name || name.length > 120 || seen.has(name)) continue;
      seen.add(name);
      entries.push({ name, button });
    }
    if (entries.length) return entries;

    // 兼容旧版/不同布局：退回到标签栏里的叶子文本。
    for (const node of tabs.querySelectorAll('div,span')) {
      if (node.children.length !== 0) continue;
      const name = (node.textContent || '').trim();
      if (!name || name.length > 120 || /^\d+$/.test(name) || seen.has(name)) continue;
      seen.add(name);
      entries.push({ name, button: node });
    }
    return entries;
  }

  function findVisuallyActiveTab(entries) {
    if (!entries.length) return '';
    const selected = entries.find((entry) => {
      const button = entry.button;
      return button.getAttribute('aria-selected') === 'true' ||
        button.getAttribute('aria-current') === 'true' ||
        button.classList.contains('active') ||
        button.classList.contains('selected');
    });
    if (selected) return selected.name;

    const colored = entries.filter((entry) => {
      const background = window.getComputedStyle(entry.button).backgroundColor;
      return background && background !== 'transparent' && !/^rgba\(0,\s*0,\s*0,\s*0\)$/.test(background);
    });
    return colored.length === 1 ? colored[0].name : '';
  }

  function stripChatCountSuffix(title) {
    return String(title || '').replace(/\s*\+\s*\d+.*$/, '').trim();
  }

  function resolveChatName(history, title) {
    const entries = getTabEntries();
    const names = entries.map((entry) => entry.name);

    // 多标签页时，Steam 会把窗口标题变成「当前聊天 + N 聊天」之类。
    // 用标签名去匹配标题开头，可以避开本地化后缀，也不依赖标签栏被压缩后的显示状态。
    const prefixMatches = names
      .filter((name) => title === name || title.startsWith(`${name} `) || title.startsWith(`${name}+`))
      .sort((a, b) => b.length - a.length);
    if (prefixMatches.length) return prefixMatches[0];

    const cleanedTitle = stripChatCountSuffix(title);
    if (cleanedTitle && names.includes(cleanedTitle)) return cleanedTitle;

    const visuallyActive = findVisuallyActiveTab(entries);
    if (visuallyActive) return visuallyActive;

    const derived = deriveCounterpartName(history);
    if (derived) return derived;

    if (cleanedTitle) return cleanedTitle;
    if (title) return title;
    return names[0] || '';
  }

  function deriveCounterpartName(history) {
    if (!history) return '';
    let selfName = '';
    const others = new Set();
    for (const block of history.querySelectorAll('.ChatMessageBlock')) {
      const speakerEl = block.querySelector('.speakerName');
      if (!speakerEl) continue;
      const name = (speakerEl.textContent || '').trim();
      if (!name) continue;
      if (block.querySelector('.ChatSpeaker.isCurrentUser')) selfName = name;
      else others.add(name);
    }
    if (!selfName && others.size === 0) return '';
    if (others.size === 1) return Array.from(others)[0];
    return '';
  }

  function getChatInfo() {
    const history = getActiveHistory();
    const open = Boolean(history);
    const title = (document.title || '').trim();
    const hash = window.location.hash || '';

    let hashKey = '';
    const matched = hash.match(/\/(friends|chat|groupchat|group)\/([^/?#]+)/i);
    if (matched) {
      hashKey = `web:${matched[1].toLowerCase()}:${safeDecode(matched[2])}`;
    }

    const name = open ? resolveChatName(history, title) : '';
    return {
      open,
      name,
      key: hashKey || `name:${name}`,
      title,
      hash,
      url: window.location.href,
    };
  }

  function findReactPropsMatch(element, matcher) {
    if (!element) return null;
    const key = Object.keys(element).find((name) =>
      name.startsWith('__reactFiber$') || name.startsWith('__reactInternalInstance$'));
    let fiber = key ? element[key] : null;
    for (let depth = 0; fiber && depth < 24; depth += 1, fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (!props || typeof props !== 'object') continue;
      try {
        const value = matcher(props);
        if (value) return value;
      } catch (error) {
        return null;
      }
    }
    return null;
  }

  function getChatTabViewEntries() {
    const tabButtons = $$page('.ChatTabs [role="button"]');
    const dialogs = $page('.chatDialogs');
    if (!tabButtons.length || !dialogs) return [];
    const tabEntries = [];
    for (const button of tabButtons) {
      const info = findReactPropsMatch(button, (props) => {
        const tab = props.tab;
        if (!tab || typeof tab.GetUniqueID !== 'function' || typeof tab.GetTabName !== 'function') return null;
        return {
          uniqueId: String(tab.GetUniqueID()),
          name: String(tab.GetTabName() || ''),
        };
      });
      if (!info) continue;
      const holder = button.querySelector('.labelHolder') || button;
      const raw = ((holder || button).innerText || '').trim();
      const label = raw.split('\n').map((line) => line.trim()).find(Boolean) || '';
      tabEntries.push({ button, uniqueId: info.uniqueId, name: info.name, label });
    }
    if (!tabEntries.length) return [];
    const viewEntries = [];
    for (const child of Array.from(dialogs.children)) {
      if (!child || child.nodeType !== 1 || child.classList.contains('emptyChatDialogs')) continue;
      const info = findReactPropsMatch(child, (props) => {
        if (props.chatView && props.chatView.chat) {
          const chat = props.chatView.chat;
          if (chat.unique_id !== undefined && chat.name !== undefined) {
            return { uniqueId: String(chat.unique_id), name: String(chat.name || '') };
          }
        }
        if (props.groupView && typeof props.groupView.GetGroup === 'function') {
          const group = props.groupView.GetGroup();
          if (group && group.unique_id !== undefined && group.name !== undefined) {
            return { uniqueId: String(group.unique_id), name: String(group.name || '') };
          }
        }
        return null;
      });
      if (!info) continue;
      viewEntries.push({
        view: child,
        uniqueId: info.uniqueId,
        name: info.name,
        active: child.getAttribute('data-activechat') === 'true' || isStyleVisible(child),
      });
    }
    const entries = [];
    for (const tab of tabEntries) {
      const matches = viewEntries.filter((view) => view.uniqueId === tab.uniqueId);
      if (matches.length !== 1) continue;
      entries.push({
        name: tab.name || matches[0].name,
        label: tab.label,
        viewName: matches[0].name,
        button: tab.button,
        uniqueId: tab.uniqueId,
        view: matches[0].view,
        active: matches[0].active,
      });
    }
    return entries;
  }

  function getActiveChatRoot() {
    const history = getActiveHistory();
    const root = history ? history.closest('.chatWindow') : null;
    if (root) return root;
    return $page('.chatWindow[data-activechat="true"]') || null;
  }

  function findChatViewForTarget(target) {
    if (!target) return null;
    const info = getChatInfo();
    if (info.open && info.key === target.key) {
      const root = getActiveChatRoot();
      if (root) return { root, active: true, name: info.name, entry: null };
      return { root: null, active: true, name: info.name, entry: null, currentOnly: true };
    }
    if (!String(target.key || '').startsWith('name:')) return null;
    const wantedNames = new Set([target.key.slice('name:'.length), target.name].filter(Boolean));
    const matches = getChatTabViewEntries().filter((entry) =>
      wantedNames.has(entry.name) || wantedNames.has(entry.label) || wantedNames.has(entry.viewName));
    if (matches.length !== 1) return null;
    const entry = matches[0];
    if (!entry.view || !entry.view.isConnected) return null;
    return { root: entry.view, active: entry.active, name: entry.name, entry };
  }

  // ---------------------------------------------------------------------------
  // 消息解析与规则匹配
  // ---------------------------------------------------------------------------

  function parseMessageElement(source) {
    if (!source) return null;
    const msgEl = source.matches && source.matches('.msg') ? source : source.querySelector ? source.querySelector('.msg') : null;
    if (!msgEl) return null;

    const block = msgEl.closest('.ChatMessageBlock');
    const own = msgEl.classList.contains('isCurrentUser') || Boolean(block && block.querySelector('.ChatSpeaker.isCurrentUser'));
    const speakerEl = block ? block.querySelector('.speakerName') : null;
    const timeEl = block ? block.querySelector('.speakerTimeStamp') : null;

    const textParts = [];
    const emoticons = [];
    const stickers = [];
    const images = [];
    const links = [];
    for (const textEl of msgEl.querySelectorAll('.msgText')) {
      const part = (textEl.innerText !== undefined ? textEl.innerText : textEl.textContent) || '';
      if (part.trim()) textParts.push(part.replace(/\u00a0/g, ' ').trim());
      for (const img of textEl.querySelectorAll('img')) {
        const src = img.currentSrc || img.src || '';
        if (src) images.push(src);
        const stickerMatch = src.match(/\/economy\/sticker\/([^/?#]+)/i);
        if (stickerMatch) {
          const type = cleanStickerType(safeDecode(stickerMatch[1]));
          if (type) stickers.push(type);
          continue;
        }
        const emoticonMatch = src.match(/\/economy\/emoticon(?:large)?\/([^/?#]+)/i);
        if (emoticonMatch) {
          const name = cleanEmoticonName(safeDecode(emoticonMatch[1])) ||
            cleanEmoticonName(img.getAttribute('alt') || img.getAttribute('title') || '');
          if (name) emoticons.push(name);
        }
      }
      for (const link of textEl.querySelectorAll('a[href]')) {
        const href = link.getAttribute('href');
        if (href) links.push(href);
      }
    }

    return {
      own,
      speaker: speakerEl ? (speakerEl.textContent || '').trim() : '',
      time: timeEl ? (timeEl.textContent || '').trim() : '',
      text: textParts.join('\n').trim(),
      emoticons: Array.from(new Set(emoticons)),
      stickers: Array.from(new Set(stickers)),
      images: Array.from(new Set(images)),
      links: Array.from(new Set(links)),
    };
  }

  function messageFingerprint(message) {
    return JSON.stringify([
      message.own ? 1 : 0,
      message.speaker || '',
      message.time || '',
      message.text || '',
      message.emoticons || [],
      message.stickers || [],
      message.images || [],
      message.links || [],
    ]);
  }

  function matchRule(message, rule) {
    if (!message || !rule || rule.enabled === false) return false;
    const trigger = rule.trigger || {};
    const kind = trigger.kind || 'text';

    if (kind === 'any') return true;

    if (kind === 'text') {
      const wanted = String(trigger.value || '').replace(/\s+/g, ' ').trim();
      if (!wanted) return false;
      const actual = String(message.text || '').replace(/\s+/g, ' ').trim();
      if (!actual) return false;
      const ignoreCase = trigger.ignoreCase !== false;
      const left = ignoreCase ? actual.toLowerCase() : actual;
      const right = ignoreCase ? wanted.toLowerCase() : wanted;
      return trigger.mode === 'equals' ? left === right : left.includes(right);
    }

    if (kind === 'emoticon') {
      const wanted = cleanEmoticonName(trigger.value).toLowerCase();
      if (!wanted) return false;
      return message.emoticons.some((name) => cleanEmoticonName(name).toLowerCase() === wanted);
    }

    if (kind === 'sticker') {
      const wanted = cleanStickerType(trigger.value).toLowerCase();
      if (!wanted) return false;
      return message.stickers.some((type) => cleanStickerType(type).toLowerCase() === wanted);
    }

    return false;
  }

  function findMatchingRules(target, message) {
    return (target.rules || []).filter((candidate) => candidate.enabled !== false && matchRule(message, candidate));
  }

  function formatReply(reply) {
    if (!reply) return '';
    const kind = reply.kind || 'text';
    const raw = String(reply.value ?? '');
    if (kind === 'text') return raw.trim() ? raw : '';
    if (kind === 'emoticon') {
      const name = cleanEmoticonName(raw);
      return name ? `:${name}:` : '';
    }
    if (kind === 'sticker') {
      const type = cleanStickerType(raw);
      return type ? `/sticker ${type}` : '';
    }
    return '';
  }

  function describeMessage(message) {
    const parts = [];
    for (const type of message.stickers) parts.push(`贴纸[${type}]`);
    for (const name of message.emoticons) parts.push(`表情[:${name}:]`);
    if (message.text) parts.push(`文本「${truncate(message.text.replace(/\s+/g, ' '), 100)}」`);
    if (!parts.length) parts.push('非文本内容');
    return { summary: parts.join(' + '), speaker: message.speaker || '对方' };
  }

  function ruleLogLabel(rule) {
    const name = String(rule?.name || '').trim();
    return name ? `规则「${truncate(name, 40)}」` : '规则';
  }

  function describeTrigger(rule) {
    const trigger = rule.trigger;
    if (trigger.kind === 'text') {
      const mode = trigger.mode === 'equals' ? '完全一致' : '包含';
      return `文本${mode}「${truncate(String(trigger.value).replace(/\s+/g, ' '), 80)}」${trigger.ignoreCase === false ? '' : '（忽略大小写）'}`;
    }
    if (trigger.kind === 'emoticon') return `表情 :${cleanEmoticonName(trigger.value)}:`;
    if (trigger.kind === 'sticker') return `贴纸 [${cleanStickerType(trigger.value)}]`;
    if (trigger.kind === 'any') return '任意消息';
    return '';
  }

  function describeWire(wire) {
    if (wire.startsWith('/sticker ')) return `贴纸 ${wire}`;
    if (/^:[^:]+:$/.test(wire)) return `表情 ${wire}`;
    return `文本「${truncate(wire.replace(/\s+/g, ' '), 120)}」`;
  }

  // ---------------------------------------------------------------------------
  // 多窗口协调
  //
  // 同一个 Steam 好友可能同时在两个聊天窗口里打开。两个窗口都会收到消息、
  // 都有相同配置，如果各自回复一次，对方就会看到两条回复。这里使用 Web Locks
  // 为当前自动回复聊天和每个正在持续发送的后台聊天分别持有锁，保证同一个聊天
  // 只有一个窗口负责发送；聊天关闭、标签页关闭或关闭总开关时会释放对应的锁。
  // ---------------------------------------------------------------------------

  const REPLIER_LOCK_PREFIX = 'steam-auto-reply:replier:';

  function detectLocksSupport() {
    try {
      return typeof navigator !== 'undefined' &&
        Boolean(navigator.locks) &&
        typeof navigator.locks.request === 'function';
    } catch (error) {
      return false;
    }
  }

  // 持续发送的运行时状态（不写入配置；刷新、关闭聊天窗口或关闭标签页后会停止，切换聊天会继续）。
  const repeatSends = new Map();
  // 启动持续发送时，如果当前聊天没有可用的自动回复规则，临时让协调锁知道
  // 这个聊天仍然需要由本窗口负责。
  const repeatStarting = new Set();
  // 持续发送最短可设到 300ms；主 tick 每秒一次不够，所以只在有活动任务时
  // 额外启动一个更高频的调度器。
  let repeatFastTimer = null;

  function targetHasUsableRule(target) {
    return (target.rules || []).some((rule) => {
      if (!rule || rule.enabled === false) return false;
      if (!formatReply(rule.reply)) return false;
      const trigger = rule.trigger || {};
      if (trigger.kind === 'any') return true;
      if (trigger.kind === 'text') return String(trigger.value || '').trim() !== '';
      if (trigger.kind === 'emoticon') return cleanEmoticonName(trigger.value) !== '';
      if (trigger.kind === 'sticker') return cleanStickerType(trigger.value) !== '';
      return false;
    });
  }

  const leadership = {
    supported: detectLocksSupport(),
    locks: new Map(),
    pending: new Map(),
    blockedKeys: new Set(),
  };

  function isLeadershipHeld(key) {
    return leadership.locks.has(key);
  }

  function isLeadershipBlocked(key) {
    return leadership.blockedKeys.has(key);
  }

  function currentHeldLeadershipKey() {
    const info = getChatInfo();
    return info.open && leadership.locks.has(info.key) ? info.key : null;
  }

  function currentBlockedLeadershipKey() {
    const info = getChatInfo();
    return info.open && leadership.blockedKeys.has(info.key) ? info.key : null;
  }

  function desiredLeadershipKeys() {
    const keys = new Set();
    if (!leadership.supported || !config.enabled) return keys;
    for (const target of config.targets) {
      if (!target.enabled) continue;
      const repeatRequested = repeatSends.get(target.id)?.active === true || repeatStarting.has(target.id);
      if (!repeatRequested && !targetHasUsableRule(target)) continue;
      if (findChatViewForTarget(target)) keys.add(target.key);
    }
    return keys;
  }

  function releaseLeadershipKey(key) {
    const handle = leadership.locks.get(key);
    if (!handle) return;
    leadership.locks.delete(key);
    try {
      handle.release();
    } catch (error) {
      // 释放锁失败不影响后续逻辑。
    }
  }

  function releaseAllLeadership() {
    for (const key of Array.from(leadership.locks.keys())) releaseLeadershipKey(key);
  }

  function resolveAllPendingLeadership(value) {
    for (const [key, entry] of Array.from(leadership.pending.entries())) {
      leadership.pending.delete(key);
      try {
        entry.resolve(value);
      } catch (error) {
        // 单个等待中的调用失败不影响其他调用。
      }
    }
  }

  function disableLeadershipCoordination(error) {
    if (error && error.name === 'AbortError') return;
    if (leadership.supported) console.warn('[SteamAutoReply] 跨窗口协调不可用，改为独立回复', error);
    leadership.supported = false;
    releaseAllLeadership();
    resolveAllPendingLeadership(true);
  }

  function acquireLeadership(key) {
    if (!leadership.supported) return Promise.resolve(true);
    if (leadership.locks.has(key)) return Promise.resolve(true);
    const existing = leadership.pending.get(key);
    if (existing) return existing.promise;
    if (!desiredLeadershipKeys().has(key)) return Promise.resolve(false);

    let resolveAttempt;
    let settled = false;
    const entry = {
      promise: new Promise((resolve) => {
        resolveAttempt = resolve;
      }),
      resolve: null,
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      leadership.pending.delete(key);
      resolveAttempt(value);
    };
    entry.resolve = finish;
    leadership.pending.set(key, entry);

    const rejectRequest = (error) => {
      if (error && error.name === 'AbortError') {
        finish(false);
        return;
      }
      disableLeadershipCoordination(error);
      finish(true);
    };

    try {
      navigator.locks.request(`${REPLIER_LOCK_PREFIX}${key}`, { ifAvailable: true }, (lock) => {
        if (!lock) {
          if (desiredLeadershipKeys().has(key)) leadership.blockedKeys.add(key);
          finish(false);
          return undefined;
        }
        if (!desiredLeadershipKeys().has(key)) {
          finish(false);
          return undefined;
        }
        leadership.blockedKeys.delete(key);
        let resolveHold;
        const hold = new Promise((resolve) => {
          resolveHold = resolve;
        });
        const handle = {
          release: () => {
            if (leadership.locks.get(key) === handle) leadership.locks.delete(key);
            resolveHold();
          },
        };
        leadership.locks.set(key, handle);
        finish(true);
        return hold;
      }).catch(rejectRequest);
    } catch (error) {
      rejectRequest(error);
    }
    return entry.promise;
  }

  function syncLeadership() {
    if (!leadership.supported) return;
    const desired = desiredLeadershipKeys();
    for (const key of Array.from(leadership.locks.keys())) {
      if (!desired.has(key)) releaseLeadershipKey(key);
    }
    for (const key of Array.from(leadership.blockedKeys)) {
      if (!desired.has(key)) leadership.blockedKeys.delete(key);
    }
    for (const key of desired) {
      if (!leadership.locks.has(key) && !leadership.pending.has(key)) acquireLeadership(key);
    }
  }

  // ---------------------------------------------------------------------------
  // 聊天记录监听
  // ---------------------------------------------------------------------------

  // 每个已打开且已配置的聊天视图各有一个监听器；后台标签页也保持监听。
  const historyMonitors = new Map();

  function lastMessageElement(history) {
    const messages = history.querySelectorAll('.msg');
    return messages.length ? messages[messages.length - 1] : null;
  }

  function rebaseHistoryMonitor(state) {
    const history = state.history;
    if (!history) return;
    state.seen = new WeakSet();
    state.errorSeen = new WeakSet();
    for (const message of history.querySelectorAll('.msg')) state.seen.add(message);
    for (const errorMessage of history.querySelectorAll('.msg.ChatMessageErrorSending')) {
      state.errorSeen.add(errorMessage);
    }
    state.anchor = lastMessageElement(history);
  }

  function attachHistoryMonitor(history, target) {
    if (!history || !history.isConnected) return;
    let state = historyMonitors.get(history);
    if (state) {
      state.targetId = target.id;
      state.targetKey = target.key;
      state.targetName = target.name || '';
      return state;
    }
    state = {
      history,
      targetId: target.id,
      targetKey: target.key,
      targetName: target.name || '',
      observer: null,
      anchor: null,
      seen: new WeakSet(),
      errorSeen: new WeakSet(),
    };
    state.observer = new MutationObserver((mutations) => onHistoryMutations(state, mutations));
    state.observer.observe(history, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class'],
    });
    historyMonitors.set(history, state);
    rebaseHistoryMonitor(state);
    return state;
  }

  function detachHistoryMonitor(history) {
    const state = historyMonitors.get(history);
    if (!state) return;
    try {
      state.observer?.disconnect();
    } catch (error) {
      // 忽略断开异常。
    }
    historyMonitors.delete(history);
  }

  function processNewSendErrors(state, errorElements) {
    if (!errorElements.length) return;
    const history = state.history;
    if (!history) return;
    const checkedErrors = new Set();
    for (const errorEl of errorElements) {
      if (checkedErrors.has(errorEl)) continue;
      checkedErrors.add(errorEl);
      if (state.errorSeen.has(errorEl)) continue;
      state.errorSeen.add(errorEl);
      if (!errorEl.isConnected || !history.contains(errorEl)) continue;
      if (!errorEl.matches('.msg.isCurrentUser')) continue;
      try {
        registerSteamSendFailure(errorEl, state.targetName || '');
      } catch (error) {
        console.warn('[SteamAutoReply] 处理发送失败消息时出错', error);
      }
    }
  }

  const backgroundErrorMonitors = new Map();

  function collectBackgroundSendErrors(mutations) {
    const attributeErrors = [];
    const addedErrors = [];
    let addedMessages = 0;
    const addError = (node, list) => {
      if (node && node.nodeType === 1 && node.matches?.('.msg.ChatMessageErrorSending')) list.push(node);
    };
    for (const mutation of mutations) {
      if (mutation.type === 'attributes') {
        addError(mutation.target, attributeErrors);
        continue;
      }
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== 1) continue;
        addError(node, addedErrors);
        if (node.querySelectorAll) {
          for (const errorEl of node.querySelectorAll('.msg.ChatMessageErrorSending')) addedErrors.push(errorEl);
          if (node.matches?.('.msg')) addedMessages += 1;
          addedMessages += node.querySelectorAll('.msg').length;
        }
      }
    }
    return { attributeErrors, addedErrors, addedMessages };
  }

  function attachBackgroundErrorMonitor(history, targetName) {
    const seen = new WeakSet();
    for (const errorEl of history.querySelectorAll('.msg.ChatMessageErrorSending')) seen.add(errorEl);
    const observer = new MutationObserver((mutations) => {
      if (!history.isConnected) return;
      const { attributeErrors, addedErrors, addedMessages } = collectBackgroundSendErrors(mutations);
      const errors = [];
      if (addedMessages <= 4) errors.push(...addedErrors);
      else for (const errorEl of addedErrors) seen.add(errorEl);
      errors.push(...attributeErrors);
      for (const errorEl of errors) {
        if (!errorEl.isConnected || !history.contains(errorEl)) continue;
        if (!errorEl.matches('.msg.isCurrentUser')) continue;
        if (seen.has(errorEl)) continue;
        seen.add(errorEl);
        try {
          registerSteamSendFailure(errorEl, targetName);
        } catch (error) {
          console.warn('[SteamAutoReply] 处理后台聊天发送失败时出错', error);
        }
      }
    });
    observer.observe(history, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class'],
    });
    backgroundErrorMonitors.set(history, { observer, seen, targetName });
  }

  function syncBackgroundErrorMonitors() {
    const wanted = new Map();
    for (const [targetId, state] of repeatSends.entries()) {
      if (!state.active) continue;
      const target = findTargetById(targetId);
      if (!config.enabled || !target || !target.enabled) continue;
      const view = findChatViewForTarget(target);
      const history = view?.root?.querySelector('.chatHistory');
      if (!history) continue;
      wanted.set(history, target.name || state.targetName || '');
    }
    for (const [history, entry] of Array.from(backgroundErrorMonitors.entries())) {
      if (!wanted.has(history) || !history.isConnected) {
        entry.observer.disconnect();
        backgroundErrorMonitors.delete(history);
      }
    }
    for (const [history, targetName] of wanted) {
      const existing = backgroundErrorMonitors.get(history);
      if (existing) {
        existing.targetName = targetName;
        continue;
      }
      attachBackgroundErrorMonitor(history, targetName);
    }
  }

  function onHistoryMutations(state, mutations) {
    const history = state.history;
    if (!history) return;
    if (!history.isConnected) {
      detachHistoryMonitor(history);
      return;
    }
    const target = findTargetById(state.targetId);
    if (!config.enabled || !target || !target.enabled) return;

    const added = [];
    const attributeErrors = [];
    const addedErrors = [];
    const collectErrorNodes = (node) => {
      if (node.nodeType !== 1) return;
      if (node.matches && node.matches('.msg.ChatMessageErrorSending')) addedErrors.push(node);
      if (node.querySelectorAll) {
        for (const errorMessage of node.querySelectorAll('.msg.ChatMessageErrorSending')) {
          addedErrors.push(errorMessage);
        }
      }
    };

    for (const mutation of mutations) {
      if (mutation.type === 'attributes') {
        const target = mutation.target;
        if (target.nodeType === 1 && target.matches && target.matches('.msg.ChatMessageErrorSending')) {
          attributeErrors.push(target);
        }
        continue;
      }
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== 1) continue;
        collectErrorNodes(node);
        if (node.matches && node.matches('.msg')) added.push(node);
        if (node.querySelectorAll) {
          for (const message of node.querySelectorAll('.msg')) added.push(message);
        }
      }
    }

    // 已有消息变成发送失败时，这通常是当前发送操作的结果；即使同批次
    // 还插入了很多新消息，也要先处理，避免重新基线时把它当成历史错误。
    processNewSendErrors(state, attributeErrors);

    // 一次出现大量消息，通常是切换会话或加载历史记录，不作为“新收到”的消息处理。
    if (added.length > 4) {
      rebaseHistoryMonitor(state);
      return;
    }

    // 之前的锚点消失，说明消息列表被重建，同样重新建立基线，避免回复历史消息。
    if (state.anchor && !state.anchor.isConnected) {
      rebaseHistoryMonitor(state);
      return;
    }

    processNewSendErrors(state, addedErrors);

    if (!added.length) {
      if (state.anchor && !state.anchor.isConnected) state.anchor = lastMessageElement(history);
      return;
    }

    const anchor = state.anchor;
    const unique = Array.from(new Set(added)).filter((message) => message.isConnected && history.contains(message));
    unique.sort((a, b) => {
      if (a === b) return 0;
      return a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    });

    const batchContext = { messages: new Set() };
    for (const messageEl of unique) {
      if (state.seen.has(messageEl)) continue;
      state.seen.add(messageEl);
      if (anchor && !(anchor.compareDocumentPosition(messageEl) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      try {
        handleIncomingMessage(messageEl, batchContext, target.id);
      } catch (error) {
        console.warn('[SteamAutoReply] 处理消息时出错', error);
      }
    }

    state.anchor = lastMessageElement(history) || state.anchor;
  }

  function ensureMonitoring() {
    const wanted = new Map();
    if (config.enabled) {
      for (const target of config.targets) {
        if (!target.enabled) continue;
        const view = findChatViewForTarget(target);
        if (!view) continue;
        const history = view.root ? view.root.querySelector('.chatHistory') : getActiveHistory();
        if (!history || !history.isConnected) continue;
        if (wanted.has(history)) continue;
        wanted.set(history, target);
      }
    }

    for (const history of Array.from(historyMonitors.keys())) {
      if (!history.isConnected || !wanted.has(history)) detachHistoryMonitor(history);
    }

    for (const [history, target] of wanted) {
      const state = historyMonitors.get(history);
      if (state) {
        state.targetId = target.id;
        state.targetKey = target.key;
        state.targetName = target.name || '';
        if (state.anchor && (!state.anchor.isConnected || !history.contains(state.anchor))) {
          state.anchor = lastMessageElement(history);
        }
      } else {
        attachHistoryMonitor(history, target);
      }
    }
  }

  function handleIncomingMessage(messageEl, batchContext = null, targetId = null) {
    if (!config.enabled || isSendBlocked()) return;

    const target = targetId ? findTargetById(targetId) : findTargetByKey(getChatInfo().key);
    if (!target || !target.enabled) return;

    const message = parseMessageElement(messageEl);
    if (!message || message.own || !message.speaker) return;

    // 同一个 MutationObserver 批次里，如果出现内容完全相同的消息节点
    // （例如 Steam 重绘导致同一消息被插入两次），只回复一次。
    if (batchContext) {
      const fingerprint = messageFingerprint(message);
      if (batchContext.messages.has(fingerprint)) return;
      batchContext.messages.add(fingerprint);
    }

    if (!findMatchingRules(target, message).length) return;

    const proceed = () => {
      if (!config.enabled || isSendBlocked()) return;
      const currentTarget = findTargetById(target.id);
      if (!currentTarget || !currentTarget.enabled) return;
      if (!findMatchingRules(currentTarget, message).length) return;
      if (!findChatViewForTarget(currentTarget)) return;

      scheduleRepliesForMessage(currentTarget, message);
    };

    // 多个窗口打开同一个聊天时，通过 Web Locks 保证只有一个窗口负责回复。
    if (!leadership.supported || isLeadershipHeld(target.key)) {
      proceed();
      return;
    }

    acquireLeadership(target.key).then((acquired) => {
      if (acquired) proceed();
    }).catch((error) => {
      console.warn('[SteamAutoReply] 获取跨窗口锁失败，改为独立回复', error);
      proceed();
    });
  }

  // ---------------------------------------------------------------------------
  // 发送队列
  // ---------------------------------------------------------------------------

  const queue = {
    jobs: [],
    pumping: false,
    activeJob: null,
    lastSentAt: new Map(),
  };

  // 连发保护：同一目标在短时间内连续命中多条消息时，只生成一轮回复（每条命中的规则各一条）。
  const burstReplies = new Map();
  let burstSequence = 0;

  // Steam 发送失败（例如触发频率限制）后的全局自动回复退避。
  const sendGate = {
    blockedUntil: 0,
    failures: 0,
    lastFailureAt: 0,
  };

  function sendGateRemainingMs() {
    return Math.max(0, sendGate.blockedUntil - Date.now());
  }

  function isSendBlocked() {
    return sendGateRemainingMs() > 0;
  }

  function repeatSeconds(ms) {
    return Number((Number(ms) / 1000).toFixed(3));
  }

  function hasPendingRepeatJob(targetId) {
    return Boolean(
      (queue.activeJob && queue.activeJob.source === 'repeat' && queue.activeJob.targetId === targetId) ||
      queue.jobs.some((job) => job.source === 'repeat' && job.targetId === targetId),
    );
  }

  function removeQueuedRepeatJobs(targetId) {
    for (let index = queue.jobs.length - 1; index >= 0; index -= 1) {
      const job = queue.jobs[index];
      if (job.source === 'repeat' && job.targetId === targetId) queue.jobs.splice(index, 1);
    }
  }

  function activeRepeatSendCount() {
    let count = 0;
    for (const state of repeatSends.values()) {
      if (state.active) count += 1;
    }
    return count;
  }

  function syncRepeatFastTimer() {
    const active = activeRepeatSendCount() > 0;
    if (active && !repeatFastTimer) {
      repeatFastTimer = setInterval(() => {
        if (activeRepeatSendCount() === 0) {
          clearInterval(repeatFastTimer);
          repeatFastTimer = null;
          return;
        }
        const now = Date.now();
        let due = false;
        for (const state of repeatSends.values()) {
          if (state.active && now >= state.nextAt) {
            due = true;
            break;
          }
        }
        if (!due) return;
        try {
          processRepeatSends();
        } catch (error) {
          console.warn('[SteamAutoReply] repeat timer error', error);
        }
      }, REPEAT_FAST_TICK_MS);
    } else if (!active && repeatFastTimer) {
      clearInterval(repeatFastTimer);
      repeatFastTimer = null;
    }
  }

  async function startRepeatSend(targetId) {
    if (repeatStarting.has(targetId)) return false;
    const target = findTargetById(targetId);
    if (!target) return false;
    if (!config.enabled) {
      showNotice('请先打开自动回复总开关，再开始持续发送。', 'error');
      return false;
    }
    if (!target.enabled) {
      showNotice('请先启用这个监听对象，再开始持续发送。', 'error');
      return false;
    }
    if (!findChatViewForTarget(target)) {
      showNotice('请先打开这个聊天的标签页，再开始持续发送。', 'error');
      return false;
    }
    if (isSendBlocked()) {
      showNotice(`Steam 限流冷却中，请约 ${Math.ceil(sendGateRemainingMs() / 1000)} 秒后再开始持续发送。`, 'error');
      return false;
    }
    const wire = formatReply(target.repeatSend);
    if (!wire) {
      showNotice('请先填写要持续发送的内容（表情填名称，贴纸填类型）。', 'error');
      return false;
    }
    if (repeatSends.get(targetId)?.active) return true;

    repeatStarting.add(targetId);
    try {
      if (leadership.supported && !isLeadershipHeld(target.key)) {
        const acquired = await acquireLeadership(target.key);
        if (!acquired) {
          showNotice('该聊天由另一个窗口负责，无法在这里启动持续发送。', 'error');
          return false;
        }
      }
      const latestTarget = findTargetById(targetId);
      if (!config.enabled || !latestTarget || !latestTarget.enabled || !findChatViewForTarget(latestTarget)) {
        showNotice('聊天标签页已关闭或状态已变化，持续发送未启动。', 'error');
        return false;
      }
      if (isSendBlocked()) {
        showNotice('Steam 限流冷却中，持续发送未启动。', 'error');
        return false;
      }
      const latestWire = formatReply(latestTarget.repeatSend);
      if (!latestWire) {
        showNotice('持续发送内容为空，未启动。', 'error');
        return false;
      }
      repeatSends.set(targetId, {
        active: true,
        targetId,
        targetName: latestTarget.name || '聊天',
        nextAt: Date.now(),
        sentCount: 0,
        lastSentAt: 0,
        lastSummaryAt: 0,
        startedAt: Date.now(),
        stopReason: '',
      });
      addLog(
        'info',
        `开始持续发送 ${latestTarget.name}：${describeWire(latestWire)}，间隔 ${repeatSeconds(latestTarget.repeatSend.intervalMs)} 秒；在 Steam 客户端多标签页中切换聊天会继续，Steam 限流/发送失败时会暂停并在冷却后自动继续。`,
      );
      syncRepeatFastTimer();
      syncBackgroundErrorMonitors();
      syncLeadership();
      refreshStatusUI();
      return true;
    } finally {
      repeatStarting.delete(targetId);
    }
  }

  function stopRepeatSend(targetId, reason = '') {
    const state = repeatSends.get(targetId);
    if (!state) return false;
    const wasActive = state.active === true;
    state.active = false;
    state.stopReason = reason || '';
    state.nextAt = 0;
    removeQueuedRepeatJobs(targetId);
    if (wasActive) {
      const target = findTargetById(targetId);
      const name = target?.name || state.targetName || '聊天';
      if (reason) addLog('warn', `持续发送已停止（${name}）：${reason}。`);
      else addLog('info', `已停止持续发送（${name}）。`);
      syncRepeatFastTimer();
      syncBackgroundErrorMonitors();
      syncLeadership();
      refreshStatusUI();
    }
    return wasActive;
  }

  function stopAllRepeatSends(reason) {
    for (const [targetId, state] of Array.from(repeatSends.entries())) {
      if (state.active) stopRepeatSend(targetId, reason);
    }
  }

  function completeRepeatSendJob(job, result) {
    const state = repeatSends.get(job.targetId);
    if (!state || !state.active) return;
    if (result.ok) {
      const now = Date.now();
      const target = findTargetById(job.targetId);
      if (!target) {
        stopRepeatSend(job.targetId, '监听对象已不存在');
        return;
      }
      const nextWire = formatReply(target.repeatSend);
      if (!nextWire) {
        stopRepeatSend(job.targetId, '持续发送内容为空或格式无效');
        return;
      }
      state.sentCount += 1;
      state.lastSentAt = now;
      state.nextAt = now + target.repeatSend.intervalMs;
      if (!state.lastSummaryAt || now - state.lastSummaryAt >= REPEAT_SUMMARY_INTERVAL_MS) {
        state.lastSummaryAt = now;
        addLog('ok', `持续发送中 ${state.targetName}：已发送 ${state.sentCount} 条。`);
      }
      refreshStatusUI();
      return;
    }
    if (isSendBlocked()) {
      // 限流期间保留任务，等 sendGate 冷却结束后自动继续。
      refreshStatusUI();
      return;
    }
    stopRepeatSend(job.targetId, result.reason || '发送失败');
  }

  function enqueueRepeatSend(target, wire) {
    if (queue.jobs.length >= MAX_QUEUE) return false;
    if (hasPendingRepeatJob(target.id)) return false;
    queue.jobs.push({
      targetId: target.id,
      targetName: target.name,
      wire,
      trigger: '持续发送',
      incoming: '持续发送',
      source: 'repeat',
    });
    pumpQueue();
    return true;
  }

  function processRepeatSends() {
    if (!repeatSends.size) return;
    const now = Date.now();
    for (const [targetId, state] of Array.from(repeatSends.entries())) {
      if (!state.active) continue;
      const target = findTargetById(targetId);
      if (!config.enabled || !target || !target.enabled) {
        stopRepeatSend(targetId, '自动回复总开关已关闭或监听对象已禁用');
        continue;
      }
      if (!findChatViewForTarget(target)) {
        stopRepeatSend(targetId, '目标聊天标签页已关闭');
        continue;
      }
      if (isSendBlocked()) continue;
      if (leadership.supported && !isLeadershipHeld(target.key)) continue;
      const wire = formatReply(target.repeatSend);
      if (!wire) {
        stopRepeatSend(targetId, '持续发送内容为空或格式无效');
        continue;
      }
      if (hasPendingRepeatJob(targetId)) continue;
      if (now < state.nextAt) continue;
      const intervalMs = target.repeatSend.intervalMs;
      if (enqueueRepeatSend(target, wire)) {
        state.nextAt = now + intervalMs;
      }
    }
  }

  function clearBurstReplies() {
    burstReplies.clear();
  }

  function dropBurstReply(targetId) {
    const burst = burstReplies.get(targetId);
    if (!burst) return;
    burstReplies.delete(targetId);
  }

  function scheduleBurstFlush(targetId, delayMs, revision) {
    sleep(delayMs).then(() => {
      const current = burstReplies.get(targetId);
      if (!current || current.revision !== revision) return;
      flushBurstReply(targetId);
    }).catch((error) => {
      console.warn('[SteamAutoReply] 连发保护延时处理出错', error);
    });
  }

  function logMatchedReply(target, rule, message, mergedCount = 1) {
    const described = describeMessage(message);
    const merged = mergedCount > 1 ? `（合并连续 ${mergedCount} 条命中消息，以最后一条为准）` : '';
    addLog('match', `${target.name} · ${described.speaker}：${described.summary}${merged} → 命中${ruleLogLabel(rule)}（${describeTrigger(rule)}），准备回复。`);
  }

  function enqueueRuleReplies(target, message, mergedCount = 1) {
    if (isSendBlocked()) return;
    const matches = findMatchingRules(target, message);
    for (const rule of matches) {
      const wire = formatReply(rule.reply);
      if (!wire) {
        addLog('warn', `命中${ruleLogLabel(rule)}（${describeTrigger(rule)}），但回复内容为空，已跳过。`);
        continue;
      }
      logMatchedReply(target, rule, message, mergedCount);
      enqueueReply(target, rule, message, wire);
    }
  }

  function queueBurstReply(target, message) {
    const now = Date.now();
    const revision = ++burstSequence;
    let burst = burstReplies.get(target.id);
    if (burst) {
      burst.message = message;
      burst.count += 1;
      burst.lastAt = now;
      burst.revision = revision;
    } else {
      burst = {
        targetId: target.id,
        message,
        count: 1,
        lastAt: now,
        revision,
      };
      burstReplies.set(target.id, burst);
    }
    scheduleBurstFlush(target.id, BURST_QUIET_MS, revision);
  }

  function scheduleRepliesForMessage(target, message) {
    if (target.mergeBursts) {
      queueBurstReply(target, message);
      return;
    }
    enqueueRuleReplies(target, message, 1);
  }

  function flushBurstReply(targetId) {
    const burst = burstReplies.get(targetId);
    if (!burst) return;
    const idle = Date.now() - burst.lastAt;
    if (idle < BURST_QUIET_MS) {
      scheduleBurstFlush(targetId, BURST_QUIET_MS - idle, burst.revision);
      return;
    }

    dropBurstReply(targetId);
    if (!config.enabled || isSendBlocked()) return;
    const target = findTargetById(targetId);
    if (!target || !target.enabled || !findChatViewForTarget(target)) return;
    enqueueRuleReplies(target, burst.message, burst.count);
  }

  function flushDueBursts() {
    const now = Date.now();
    for (const [targetId, burst] of Array.from(burstReplies.entries())) {
      if (now - burst.lastAt >= BURST_QUIET_MS) flushBurstReply(targetId);
    }
  }

  function registerSteamSendFailure(errorElement, sourceTargetName = '') {
    const now = Date.now();
    if (now < sendGate.blockedUntil) return;
    if (!sendGate.lastFailureAt || now - sendGate.lastFailureAt > SEND_FAILURE_FORGET_MS) {
      sendGate.failures = 0;
    }
    sendGate.failures += 1;
    const delay = Math.min(
      SEND_FAILURE_BACKOFF_BASE_MS * (2 ** Math.min(sendGate.failures - 1, 4)),
      SEND_FAILURE_BACKOFF_MAX_MS,
    );
    sendGate.blockedUntil = now + delay;
    sendGate.lastFailureAt = now;

    const queuedCount = queue.jobs.length;
    const activeRepeats = activeRepeatSendCount();
    queue.jobs.length = 0;
    const burstCount = burstReplies.size;
    clearBurstReplies();

    const rawText = errorElement?.querySelector?.('.ChatMessageErrorSendingAlert')?.textContent || '';
    const errorText = rawText.replace(/\s+/g, ' ').trim();
    const info = getChatInfo();
    const activeTarget = info.open ? findTargetByKey(info.key) : null;
    const sourceName = sourceTargetName || activeTarget?.name || '';
    const source = sourceName ? `${sourceName}：` : '';
    addLog(
      'error',
      `${source}Steam 提示发送失败${errorText ? `（${truncate(errorText, 80)}）` : ''}，已暂停发送 ${Math.round(delay / 1000)} 秒${queuedCount + burstCount ? `，并取消 ${queuedCount + burstCount} 条待发回复` : ''}${activeRepeats ? `；${activeRepeats} 个持续发送任务将在冷却结束后自动继续` : ''}。`,
    );
    refreshStatusUI();
  }

  function expireSendGateIfNeeded() {
    if (sendGate.blockedUntil && sendGate.blockedUntil <= Date.now()) {
      sendGate.blockedUntil = 0;
      addLog('warn', 'Steam 限流暂停已结束；自动回复和持续发送将自动继续。');
      refreshStatusUI();
    }
  }

  function enqueueReply(target, rule, message, wire) {
    if (queue.jobs.length >= MAX_QUEUE) {
      addLog('warn', `发送队列已满（${MAX_QUEUE} 条），忽略来自 ${target.name} 的一条消息。`);
      return;
    }
    queue.jobs.push({
      targetId: target.id,
      targetName: target.name,
      wire,
      trigger: describeTrigger(rule),
      incoming: describeMessage(message).summary,
      source: 'reply',
    });
    pumpQueue();
  }

  async function pumpQueue() {
    if (queue.pumping) return;
    queue.pumping = true;
    try {
      while (queue.jobs.length) {
        if (isSendBlocked()) {
          queue.jobs.length = 0;
          break;
        }

        const job = queue.jobs[0];
        const target = findTargetById(job.targetId);

        if (!config.enabled || !target || !target.enabled) {
          queue.jobs.shift();
          if (job.source === 'repeat') {
            stopRepeatSend(job.targetId, '自动回复总开关已关闭或监听对象已禁用');
          } else {
            addLog('warn', `已取消排队回复（${job.targetName}）：自动回复已暂停或该监听对象已禁用。`);
          }
          continue;
        }

        if (!findChatViewForTarget(target)) {
          queue.jobs.shift();
          if (job.source === 'repeat') stopRepeatSend(job.targetId, '目标聊天标签页已关闭');
          else addLog('warn', `已取消排队回复（${job.targetName}）：目标聊天已关闭或不可用。`);
          continue;
        }

        const cooldown = clamp(Number(target.cooldownMs) || 0, 0, 60000);
        const lastSentAt = queue.lastSentAt.get(target.id) || 0;
        const wait = lastSentAt + cooldown - Date.now();
        if (wait > 0) {
          await sleep(Math.min(wait, 500));
          continue;
        }

        queue.jobs.shift();
        if (job.source === 'repeat' && !repeatSends.get(job.targetId)?.active) continue;
        const restartView = findChatViewForTarget(target);
        if (!restartView) {
          if (job.source === 'repeat') stopRepeatSend(job.targetId, '目标聊天标签页已关闭');
          else addLog('warn', `已取消排队回复（${job.targetName}）：目标聊天已关闭或不可用。`);
          continue;
        }
        queue.activeJob = job;
        let result;
        try {
          result = restartView.root
            ? await sendReplyText(job.wire, { timeoutMs: 8000, viewRoot: restartView.root })
            : await sendReplyText(job.wire, { expectedKey: target.key, timeoutMs: 8000 });
        } catch (error) {
          result = { ok: false, reason: error instanceof Error ? error.message : String(error) };
        } finally {
          queue.activeJob = null;
        }
        queue.lastSentAt.set(target.id, Date.now());
        if (job.source === 'repeat') {
          completeRepeatSendJob(job, result);
        } else if (result.ok) {
          if (!isSendBlocked()) addLog('ok', `已回复 ${job.targetName}：${describeWire(job.wire)}`);
        } else if (!isSendBlocked()) {
          addLog('error', `回复 ${job.targetName} 失败：${result.reason}`);
        }
        await sleep(150);
      }
    } finally {
      queue.pumping = false;
      if (queue.jobs.length) setTimeout(() => pumpQueue(), 0);
    }
  }

  // ---------------------------------------------------------------------------
  // 查找输入框与发送
  // ---------------------------------------------------------------------------

  const SEND_LABELS = new Set([
    '发送', 'send', '送信', '보내기', 'senden', 'envoyer', 'enviar', 'enviare', 'invia',
    'отправить', 'wyślij', 'gönder', 'verzenden', 'skicka', 'gửi', 'надіслати',
    '傳送', '送出', '發送', '发送消息', '送信する', '메시지 보내기',
  ]);

  function isElementVisible(element) {
    if (!element || !element.isConnected) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = window.getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden';
  }

  function commonAncestorDepth(a, b) {
    if (!a || !b) return 0;
    const ancestors = new Set();
    for (let node = a; node; node = node.parentElement) ancestors.add(node);
    let depth = 0;
    for (let node = b; node; node = node.parentElement) {
      if (ancestors.has(node)) depth += 1;
    }
    return depth;
  }

  function findComposer() {
    const history = getActiveHistory();
    const visible = $$page('textarea').filter((textarea) => !textarea.disabled && isElementVisible(textarea));
    if (!visible.length) return { textarea: null, container: null, buttons: [] };

    let textareas = visible.filter((textarea) => textarea.maxLength > 0);
    if (!textareas.length) textareas = visible;

    let textarea = textareas[0];
    if (textareas.length > 1) {
      let bestDepth = -1;
      for (const candidate of textareas) {
        const depth = commonAncestorDepth(candidate, history);
        if (depth > bestDepth) {
          bestDepth = depth;
          textarea = candidate;
        }
      }
    }

    let container = textarea.parentElement;
    let guard = 0;
    while (container && guard < 8) {
      guard += 1;
      const visibleButtons = Array.from(container.querySelectorAll('button')).filter(isElementVisible);
      if (visibleButtons.length) return { textarea, container, buttons: visibleButtons };
      if (container === document.body) break;
      container = container.parentElement;
    }
    return { textarea, container: null, buttons: [] };
  }

  function findComposerInRoot(root) {
    if (!root || !root.isConnected) return { textarea: null, container: null, buttons: [] };
    let textarea = null;
    for (const entry of Array.from(root.querySelectorAll('.chatEntry'))) {
      const candidates = Array.from(entry.querySelectorAll('textarea')).filter((item) => !item.disabled);
      if (!candidates.length) continue;
      textarea = candidates.find((item) => item.maxLength > 0) || candidates[0] || null;
      if (textarea) break;
    }
    if (!textarea) {
      const candidates = Array.from(root.querySelectorAll('textarea')).filter((item) => !item.disabled);
      textarea = candidates.find((item) => item.maxLength > 0) || candidates[0] || null;
    }
    if (!textarea) return { textarea: null, container: null, buttons: [] };

    let container = textarea.parentElement;
    let guard = 0;
    while (container && guard < 8) {
      guard += 1;
      const buttons = Array.from(container.querySelectorAll('button'));
      if (buttons.length) return { textarea, container, buttons };
      if (container === root || container === document.body) break;
      container = container.parentElement;
    }
    return { textarea, container: null, buttons: [] };
  }

  function findSendButton(buttons) {
    for (const button of buttons) {
      if (!button.isConnected) continue;
      const labels = [
        button.title,
        button.getAttribute('aria-label') || '',
        button.textContent || '',
      ].map((value) => value.trim().toLowerCase());
      if (labels.some((label) => label && SEND_LABELS.has(label))) return button;
    }
    return null;
  }

  function setNativeValue(element, value) {
    const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value');
    if (setter && setter.set) setter.set.call(element, value);
    else element.value = value;
    element.dispatchEvent(new Event('input', { bubbles: true }));
  }

  async function sendReplyText(text, { expectedKey = '', timeoutMs = 8000, viewRoot = null } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastReason = '输入框区域被占用';

    while (Date.now() < deadline) {
      if (!viewRoot) {
        const info = getChatInfo();
        if (!info.open) return { ok: false, code: 'no-chat', reason: '没有打开的聊天' };
        if (expectedKey && info.key !== expectedKey) {
          return { ok: false, code: 'chat-switched', reason: '当前聊天已切换' };
        }
      } else if (!viewRoot.isConnected) {
        return { ok: false, code: 'detached', reason: '目标聊天界面已关闭' };
      }

      const composer = viewRoot ? findComposerInRoot(viewRoot) : findComposer();
      const textarea = composer.textarea;
      if (!textarea) return { ok: false, code: 'no-textarea', reason: '找不到聊天输入框' };

      if ((textarea.value || '').trim() !== '') {
        lastReason = '输入框中已有未发送的草稿';
        await sleep(250);
        continue;
      }

      const buttons = composer.buttons;
      const beforeDisabled = buttons.map((button) => button.disabled);
      const labeledBefore = findSendButton(buttons);

      // 输入框为空但发送按钮可用，通常说明输入区还有待发送的附件/其他内容；不要抢发。
      if (labeledBefore && labeledBefore.disabled === false) {
        return { ok: false, code: 'pending', reason: '输入区似乎还有未发送的内容（如附件），已跳过' };
      }

      setNativeValue(textarea, text);

      let sendButton = null;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        await sleep(50);
        if (!textarea.isConnected) return { ok: false, code: 'detached', reason: '聊天界面已变化' };
        const labeledNow = findSendButton(buttons);
        if (labeledNow && labeledNow.isConnected && !labeledNow.disabled) {
          sendButton = labeledNow;
          break;
        }
        for (let index = 0; index < buttons.length; index += 1) {
          const button = buttons[index];
          if (!button.isConnected) continue;
          if (beforeDisabled[index] && !button.disabled) {
            sendButton = button;
            break;
          }
        }
        if (sendButton) break;
      }

      if (!viewRoot && expectedKey) {
        const currentInfo = getChatInfo();
        if (currentInfo.key !== expectedKey) {
          if (textarea.value === text) setNativeValue(textarea, '');
          return { ok: false, code: 'chat-switched', reason: '当前聊天已切换' };
        }
      } else if (viewRoot && !viewRoot.isConnected) {
        if (textarea.value === text) setNativeValue(textarea, '');
        return { ok: false, code: 'detached', reason: '目标聊天界面已关闭' };
      }

      if (sendButton) {
        // Steam 的发送按钮位于 form 内，且同时存在按钮 onClick 和 form onSubmit
        // 两条路径。程序化 click 可能在 React 清空输入状态之前先后触发这两条路径，
        // 结果同一条回复被实际发送两次（日志仍只记录一次）。这里在本次点击期间
        // 临时阻止浏览器执行原生表单提交，只保留按钮的 onClick 发送路径。
        const preventNativeSubmit = (event) => {
          if (event.target === sendButton) event.preventDefault();
        };
        sendButton.addEventListener('click', preventNativeSubmit, true);
        try {
          sendButton.click();
        } finally {
          sendButton.removeEventListener('click', preventNativeSubmit, true);
        }
      } else {
        textarea.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        }));
      }

      let sent = false;
      for (let attempt = 0; attempt < 12; attempt += 1) {
        await sleep(100);
        if (!textarea.isConnected) return { ok: false, code: 'detached', reason: '聊天界面已变化' };
        if (textarea.value.trim() === '') {
          sent = true;
          break;
        }
        if (textarea.value !== text) {
          return { ok: false, code: 'interrupted', reason: '输入框内容在发送期间发生变化' };
        }
      }

      if (sent) return { ok: true };

      if (textarea.value === text) setNativeValue(textarea, '');
      return { ok: false, code: 'send-failed', reason: '发送未成功（输入框未清空）' };
    }

    return { ok: false, code: 'busy', reason: lastReason };
  }

  // ---------------------------------------------------------------------------
  // 页面内 UI
  // ---------------------------------------------------------------------------

  const ui = {
    host: null,
    shadow: null,
    panel: null,
    fab: null,
    fabDot: null,
    panelOpen: false,
    globalCheckbox: null,
    globalText: null,
    currentEl: null,
    noticeEl: null,
    noticeTimer: null,
    targetsEl: null,
    logsEl: null,
    modal: null,
    pickerTitle: null,
    pickerRescan: null,
    pickerBody: null,
    pickerCtx: null,
    ioEl: null,
  };

  const REPLY_KIND_OPTIONS = [
    ['text', '文本'],
    ['emoticon', '表情'],
    ['sticker', '贴纸'],
  ];
  const TRIGGER_KIND_OPTIONS = [
    ['text', '文本'],
    ['emoticon', '表情'],
    ['sticker', '贴纸'],
    ['any', '任意消息'],
  ];
  const MODE_OPTIONS = [
    ['contains', '包含'],
    ['equals', '完全一致'],
  ];

  const STYLE_TEXT = `
    :host {
      all: initial;
      position: fixed;
      inset: 0;
      z-index: 2147483000;
      pointer-events: none;
      color-scheme: dark;
      font-family: "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", sans-serif;
      font-size: 12px;
      line-height: 1.45;
      --sar-bg: #172a3a;
      --sar-bg-deep: #10202d;
      --sar-bg-raised: #1e3447;
      --sar-border: #2f5068;
      --sar-border-soft: #274257;
      --sar-text: #c8d8e5;
      --sar-text-strong: #e6f1f9;
      --sar-muted: #8ba0b2;
      --sar-accent: #66c0f4;
      --sar-accent-soft: rgba(102, 192, 244, 0.16);
      --sar-green: #7fe39a;
      --sar-yellow: #e8bc62;
      --sar-red: #ff8e8e;
      --sar-bottom: 92px;
    }
    *, *::before, *::after { box-sizing: border-box; }
    button, input, select, textarea { font: inherit; color: inherit; }
    button { cursor: pointer; }
    [hidden] { display: none !important; }
    .sar-fab {
      position: fixed;
      right: 14px;
      bottom: var(--sar-bottom);
      pointer-events: auto;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 8px 11px;
      border: 1px solid rgba(102, 192, 244, 0.45);
      border-radius: 4px;
      background: linear-gradient(180deg, #2d5673 0%, #1d3a54 100%);
      color: #d9edfb;
      font-size: 12px;
      line-height: 1;
      box-shadow: 0 2px 12px rgba(0, 0, 0, 0.5);
    }
    .sar-fab:hover { border-color: var(--sar-accent); color: #ffffff; }
    .sar-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #8494a2;
      box-shadow: 0 0 0 2px rgba(132, 148, 162, 0.18);
      flex: none;
    }
    .sar-dot.armed { background: var(--sar-green); box-shadow: 0 0 7px rgba(127, 227, 154, 0.75); }
    .sar-dot.wait { background: var(--sar-yellow); box-shadow: 0 0 7px rgba(232, 188, 98, 0.55); }
    .sar-panel {
      position: fixed;
      right: 14px;
      bottom: calc(var(--sar-bottom) + 46px);
      width: 420px;
      max-width: calc(100vw - 24px);
      max-height: calc(100vh - var(--sar-bottom) - 68px);
      min-height: 180px;
      pointer-events: auto;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      background: var(--sar-bg);
      color: var(--sar-text);
      border: 1px solid var(--sar-border);
      border-radius: 6px;
      box-shadow: 0 14px 46px rgba(0, 0, 0, 0.65);
    }
    .sar-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 12px;
      background: linear-gradient(180deg, #213c52 0%, #1b3246 100%);
      border-bottom: 1px solid var(--sar-border-soft);
      flex: none;
    }
    .sar-title { font-size: 14px; font-weight: 600; color: var(--sar-text-strong); letter-spacing: 0.2px; }
    .sar-version { font-weight: 400; font-size: 10px; color: var(--sar-muted); margin-left: 4px; }
    .sar-current {
      margin-top: 3px;
      color: var(--sar-muted);
      font-size: 11px;
      max-width: 310px;
      overflow-wrap: anywhere;
    }
    .sar-icon-btn {
      flex: none;
      width: 24px;
      height: 24px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border: 1px solid transparent;
      border-radius: 3px;
      background: transparent;
      color: var(--sar-muted);
      font-size: 18px;
      line-height: 1;
    }
    .sar-icon-btn:hover { background: var(--sar-accent-soft); color: var(--sar-text-strong); }
    .sar-body {
      padding: 10px 12px 14px;
      overflow-y: auto;
      overscroll-behavior: contain;
      min-height: 0;
    }
    .sar-global {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 7px 9px;
      background: var(--sar-bg-raised);
      border: 1px solid var(--sar-border-soft);
      border-radius: 4px;
    }
    .sar-status { font-size: 11px; color: var(--sar-muted); }
    .sar-check { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; user-select: none; }
    .sar-check-strong { font-weight: 600; color: var(--sar-text-strong); }
    .sar-check input { accent-color: var(--sar-accent); margin: 0; }
    .sar-notice {
      margin-top: 8px;
      padding: 6px 8px;
      border: 1px solid var(--sar-border);
      border-left: 3px solid var(--sar-accent);
      border-radius: 3px;
      background: rgba(102, 192, 244, 0.08);
      color: var(--sar-text);
      font-size: 11px;
    }
    .sar-notice.ok { border-left-color: var(--sar-green); background: rgba(127, 227, 154, 0.08); }
    .sar-notice.error { border-left-color: var(--sar-red); background: rgba(255, 142, 142, 0.08); }
    .sar-section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-top: 12px;
      margin-bottom: 4px;
    }
    .sar-section-title { font-weight: 600; color: var(--sar-text-strong); }
    .sar-hint { color: var(--sar-muted); font-size: 11px; line-height: 1.5; }
    .sar-hint-inline { color: var(--sar-muted); font-size: 11px; }
    .sar-btn {
      padding: 4px 8px;
      border: 1px solid #3c617c;
      border-radius: 3px;
      background: #284960;
      color: #d2e7f6;
      font-size: 11px;
      line-height: 1.3;
      white-space: nowrap;
    }
    .sar-btn:hover { background: #315a76; border-color: #5ca3d1; color: #ffffff; }
    .sar-btn:disabled, .sar-btn:disabled:hover { opacity: 0.55; cursor: default; background: #284960; border-color: #3c617c; color: #d2e7f6; }
    .sar-btn-primary { background: #1e6c98; border-color: #4f9dce; color: #ffffff; }
    .sar-btn-primary:hover { background: #267fb2; }
    .sar-btn-small { padding: 3px 6px; font-size: 11px; }
    .sar-btn-danger { color: #f2b7b7; border-color: #5b3c45; background: #3c2c35; }
    .sar-btn-danger:hover { background: #51353f; border-color: #a66a75; color: #ffffff; }
    .sar-targets { display: flex; flex-direction: column; gap: 9px; margin-top: 8px; }
    .sar-empty {
      padding: 12px 10px;
      border: 1px dashed var(--sar-border);
      border-radius: 4px;
      color: var(--sar-muted);
      text-align: center;
      font-size: 11px;
    }
    .sar-target {
      border: 1px solid var(--sar-border-soft);
      border-radius: 5px;
      background: #1a2e3e;
      overflow: hidden;
    }
    .sar-target.is-current { border-color: rgba(102, 192, 244, 0.65); }
    .sar-target-collapse { width: 24px; height: 24px; padding: 0; flex: none; }
    .sar-target-collapsed .sar-target-head { border-bottom: 0; }
    .sar-target-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 7px 9px;
      background: #203a4f;
      border-bottom: 1px solid var(--sar-border-soft);
    }
    .sar-target-title { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; }
    .sar-target-name {
      font-weight: 600;
      color: var(--sar-text-strong);
      font-size: 13px;
      overflow-wrap: anywhere;
    }
    .sar-badge {
      padding: 1px 5px;
      border: 1px solid rgba(102, 192, 244, 0.4);
      border-radius: 8px;
      color: var(--sar-accent);
      background: var(--sar-accent-soft);
      font-size: 10px;
      white-space: nowrap;
    }
    .sar-target-actions { display: flex; align-items: center; gap: 8px; flex: none; }
    .sar-target-meta {
      padding: 6px 9px 0;
      color: var(--sar-muted);
      font-size: 11px;
      overflow-wrap: anywhere;
    }
    .sar-target-cooldown {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 5px;
      padding: 6px 9px 0;
      color: var(--sar-muted);
      font-size: 11px;
    }
    .sar-number {
      width: 54px;
      padding: 3px 4px;
      text-align: center;
      border: 1px solid var(--sar-border);
      border-radius: 3px;
      background: var(--sar-bg-deep);
      color: var(--sar-text-strong);
    }
    .sar-rules { display: flex; flex-direction: column; gap: 7px; padding: 8px 9px 0; }
    .sar-rule {
      padding: 7px 8px;
      border: 1px solid var(--sar-border-soft);
      border-radius: 4px;
      background: #142737;
    }
    .sar-rule-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 5px;
    }
    .sar-rule-head-main { display: flex; align-items: center; gap: 6px; flex: 1 1 auto; min-width: 0; }
    .sar-rule-collapse { width: 24px; height: 24px; padding: 0; flex: none; }
    .sar-rule-name { flex: 1 1 auto; min-width: 0; }
    .sar-rule-head-actions { display: flex; align-items: center; gap: 8px; flex: none; }
    .sar-rule-collapsed { padding-bottom: 7px; }
    .sar-rule-collapsed .sar-rule-head { margin-bottom: 0; }
    .sar-line {
      display: flex;
      align-items: flex-start;
      flex-wrap: wrap;
      gap: 5px;
      margin-top: 5px;
    }
    .sar-line-label { flex: none; width: 30px; padding-top: 4px; color: var(--sar-muted); font-size: 11px; }
    .sar-select, .sar-input, .sar-textarea {
      min-width: 0;
      padding: 4px 6px;
      border: 1px solid var(--sar-border);
      border-radius: 3px;
      background: var(--sar-bg-deep);
      color: var(--sar-text-strong);
      font-size: 11px;
      outline: none;
    }
    .sar-select:focus, .sar-input:focus, .sar-textarea:focus { border-color: var(--sar-accent); box-shadow: 0 0 0 1px rgba(102, 192, 244, 0.25); }
    .sar-select { padding-right: 18px; }
    .sar-input { flex: 1 1 120px; }
    .sar-textarea { flex: 1 1 120px; resize: vertical; min-height: 40px; }
    .sar-line-value { flex: 1 1 120px; display: flex; align-items: flex-start; gap: 5px; min-width: 0; }
    .sar-line-value > .sar-input, .sar-line-value > .sar-textarea { flex: 1 1 auto; width: auto; }
    .sar-check-inline { padding-top: 3px; white-space: nowrap; }
    .sar-repeat {
      margin: 8px 9px 0;
      padding: 7px 8px;
      border: 1px solid var(--sar-border-soft);
      border-radius: 4px;
      background: #162b3b;
    }
    .sar-repeat-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 4px;
    }
    .sar-repeat-head-main { display: flex; align-items: center; gap: 6px; flex: 1 1 auto; min-width: 0; }
    .sar-repeat-collapse { width: 24px; height: 24px; padding: 0; flex: none; }
    .sar-repeat-title { color: var(--sar-text-strong); font-size: 11px; font-weight: 600; }
    .sar-repeat-collapsed { padding-bottom: 7px; }
    .sar-repeat-collapsed .sar-repeat-head { margin-bottom: 0; }
    .sar-repeat-status {
      margin-top: 5px;
      color: var(--sar-muted);
      font-size: 11px;
      line-height: 1.5;
      overflow-wrap: anywhere;
    }
    .sar-repeat-status.is-active { color: var(--sar-green); }
    .sar-repeat-status.is-warning { color: var(--sar-yellow); }
    .sar-target-add-rule { margin: 8px 9px 9px; }
    .sar-details {
      margin-top: 10px;
      border: 1px solid var(--sar-border-soft);
      border-radius: 4px;
      background: rgba(16, 32, 45, 0.55);
    }
    .sar-details > summary {
      padding: 6px 9px;
      color: var(--sar-muted);
      cursor: pointer;
      user-select: none;
    }
    .sar-details[open] > summary { border-bottom: 1px solid var(--sar-border-soft); color: var(--sar-text); }
    .sar-details-body { padding: 8px 9px; }
    .sar-io { width: 100%; min-height: 90px; font-family: Consolas, "Courier New", monospace; font-size: 10px; }
    .sar-row-buttons { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
    .sar-logs {
      max-height: 150px;
      overflow-y: auto;
      border: 1px solid var(--sar-border-soft);
      border-radius: 3px;
      padding: 4px 6px;
      background: var(--sar-bg-deep);
      font-size: 11px;
    }
    .sar-log { display: flex; gap: 6px; padding: 3px 0; border-bottom: 1px dashed rgba(47, 80, 104, 0.6); }
    .sar-log:last-child { border-bottom: none; }
    .sar-log-time { flex: none; color: var(--sar-muted); font-variant-numeric: tabular-nums; }
    .sar-log-text { overflow-wrap: anywhere; }
    .sar-log-ok .sar-log-text { color: var(--sar-green); }
    .sar-log-match .sar-log-text { color: #9ed7f7; }
    .sar-log-warn .sar-log-text { color: var(--sar-yellow); }
    .sar-log-error .sar-log-text { color: var(--sar-red); }
    .sar-help p { margin: 0 0 6px; color: var(--sar-muted); line-height: 1.6; }
    .sar-help ul { margin: 0; padding-left: 16px; color: var(--sar-muted); line-height: 1.65; }
    .sar-help li { margin-bottom: 3px; }
    .sar-help code { color: var(--sar-text); font-family: Consolas, "Courier New", monospace; }
    .sar-modal {
      position: fixed;
      inset: 0;
      z-index: 10;
      pointer-events: auto;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .sar-modal-backdrop { position: absolute; inset: 0; background: rgba(0, 0, 0, 0.62); }
    .sar-modal-box {
      position: relative;
      width: min(560px, calc(100vw - 24px));
      max-height: min(78vh, 620px);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      background: var(--sar-bg);
      border: 1px solid #3d617d;
      border-radius: 6px;
      box-shadow: 0 18px 60px rgba(0, 0, 0, 0.7);
    }
    .sar-modal-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 9px 11px;
      background: #203a4f;
      border-bottom: 1px solid var(--sar-border-soft);
      color: var(--sar-text-strong);
      font-weight: 600;
    }
    .sar-picker-body {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(92px, 1fr));
      gap: 8px;
      padding: 10px;
      overflow-y: auto;
      min-height: 80px;
    }
    .sar-picker-note { grid-column: 1 / -1; color: var(--sar-muted); font-size: 11px; line-height: 1.6; }
    .sar-picker-empty { grid-column: 1 / -1; padding: 16px 6px; color: var(--sar-muted); text-align: center; line-height: 1.7; }
    .sar-picker-item {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 4px;
      min-height: 92px;
      padding: 7px 4px;
      border: 1px solid #2f4f67;
      border-radius: 4px;
      background: #122431;
      color: var(--sar-text);
      font-size: 10px;
      text-align: center;
    }
    .sar-picker-item:hover { border-color: var(--sar-accent); background: #183246; color: #ffffff; }
    .sar-picker-item img { width: 64px; height: 64px; object-fit: contain; flex: none; }
    .sar-picker-item span { max-width: 100%; overflow-wrap: anywhere; }
    .sar-picker-warn { color: var(--sar-yellow); }
  `;

  const MARKUP_TEXT = `
    <div class="sar-shell">
      <button class="sar-fab" type="button" data-action="toggle-panel" title="打开/关闭自动回复面板">
        <span class="sar-dot" data-ref="fab-dot"></span><span>自动回复</span>
      </button>
      <section class="sar-panel" data-ref="panel" hidden aria-label="Steam 自动回复">
        <header class="sar-head">
          <div class="sar-head-main">
            <div class="sar-title">自动回复 <span class="sar-version">v${VERSION}</span></div>
            <div class="sar-current" data-ref="current">当前聊天：—</div>
          </div>
          <button class="sar-icon-btn" type="button" data-action="toggle-panel" title="关闭">×</button>
        </header>
        <div class="sar-body">
          <div class="sar-global">
            <label class="sar-check sar-check-strong"><input type="checkbox" data-ref="global-enabled" data-model="global" data-field="enabled"><span>自动回复总开关</span></label>
            <span class="sar-status" data-ref="global-text">已暂停</span>
          </div>
          <div class="sar-notice" data-ref="notice" hidden></div>
          <div class="sar-section-head">
            <span class="sar-section-title">自动回复对象</span>
            <button class="sar-btn sar-btn-primary" type="button" data-action="add-current" title="把当前打开的聊天加入监听">选择当前聊天</button>
          </div>
          <div class="sar-hint">先在 Steam 中打开目标聊天，再点「选择当前聊天」。已加入监听且仍打开的聊天标签页/聊天窗口都会被监听（包括后台标签页）；自己的消息、历史消息不会触发。</div>
          <div class="sar-targets" data-ref="targets"></div>
          <details class="sar-details">
            <summary>导入 / 导出配置</summary>
            <div class="sar-details-body">
              <textarea class="sar-textarea sar-io" data-ref="io" rows="5" spellcheck="false" placeholder="这里会显示导出的配置；也可以粘贴配置后点「导入」"></textarea>
              <div class="sar-row-buttons">
                <button class="sar-btn" type="button" data-action="export-config">导出到文本框</button>
                <button class="sar-btn" type="button" data-action="import-config">从文本框导入</button>
              </div>
              <div class="sar-hint">导入会替换现有规则并暂停总开关，确认无误后再手动开启。</div>
            </div>
          </details>
          <details class="sar-details">
            <summary>日志</summary>
            <div class="sar-details-body">
              <div class="sar-logs" data-ref="logs"></div>
              <div class="sar-row-buttons">
                <button class="sar-btn" type="button" data-action="clear-logs">清空日志</button>
              </div>
            </div>
          </details>
          <details class="sar-details">
            <summary>使用说明</summary>
            <div class="sar-details-body sar-help">
              <p>规则按从上到下的顺序匹配；一条消息可以同时命中多条启用的规则，工具会按规则顺序为每条命中的规则各发送一条回复。如果只想每条消息回复一次，请只保留一条会命中的规则。「收到」支持文本（包含 / 完全一致）、表情名称、贴纸类型，也可以选「任意消息」匹配对方发来的任何新消息；「回复」支持文本、表情、贴纸。每个监听对象标题左侧的箭头可以折叠整个对话对象分支（包括回复冷却、连发保护、持续发送和规则列表）；折叠只影响显示，自动回复和持续发送仍会继续。每条规则也可以起名字，并点标题左侧的箭头折叠。</p>
              <ul>
                <li>表情发送格式为 <code>:名称:</code>；贴纸发送格式为 <code>/sticker 类型</code>。</li>
                <li>规则和持续发送内容里点「选择」时，工具会自动短暂打开 Steam 表情包面板，扫描其中的「表情」和「贴纸」分类，再自动关闭面板；当前聊天记录里出现过的项目也会合并进来。扫描依赖 Steam 界面的结构，如果日后 Steam 更新导致自动扫描失败，仍可手动填写名称/类型。</li>
                <li>贴纸类型示例：<code>AnimationSticker4</code>。请确保填写的贴纸是自己拥有的，否则对方可能只收到空消息。</li>
                <li>所有已打开且已加入监听列表的聊天标签页都会同时监听，包括后台标签页；切换聊天时，已经排队的回复仍会发送到原来的聊天标签页（如果那个标签页已关闭则取消）。多个独立的 Steam 聊天窗口会各自监听自己的聊天，配置变化也会同步到其他窗口；多个窗口同时打开同一聊天时，只有负责的窗口会发送，其他窗口会显示「由另一个窗口负责」。未打开的聊天无法接收消息，也就不会自动回复。</li>
                <li>更新脚本后，需要关闭并重新打开聊天窗口（或重启 Steam）才会载入新版本。</li>
                <li>Steam 对连续发送消息有限流。「连发保护」开启时，短时间连续命中只回复一次；如果 Steam 仍提示发送失败，脚本会自动暂停发送并逐步延长等待时间。</li>
                <li>每个监听对象还可以开启「持续发送」：按固定间隔反复发送同一条文本、表情或贴纸。点击持续发送区域标题左侧的箭头可以折叠/展开，折叠后标题行的开始/停止按钮仍可用。目标聊天标签页打开且总开关开启时有效，在 Steam 客户端多标签页中切换聊天会在后台继续；关闭该聊天标签页、刷新窗口或关闭总开关后会停止；最低间隔 0.3 秒（默认 60 秒，建议实际使用时不要设得过短），并与自动回复共用发送队列和回复冷却。实际发送时间还会受到高频调度和 Steam 响应的影响，0.3 秒是非常容易触发限流的高频设置。如果 Steam 提示限流或发送失败，任务会暂停，冷却结束后自动继续，不需要再次点击开始；脚本不会绕过 Steam 的限流。</li>
                <li>输入框里已有草稿或附件时会跳过回复，不会覆盖你的内容。</li>
              </ul>
            </div>
          </details>
        </div>
      </section>
      <div class="sar-modal" data-ref="picker-modal" hidden>
        <div class="sar-modal-backdrop" data-action="picker-close"></div>
        <div class="sar-modal-box" role="dialog" aria-label="选择表情或贴纸">
          <div class="sar-modal-head">
            <span data-ref="picker-title">选择</span>
            <div class="sar-row-buttons" style="margin-top: 0;">
              <button class="sar-btn" type="button" data-ref="picker-rescan" data-action="picker-rescan">重新扫描</button>
              <button class="sar-btn" type="button" data-action="picker-close">关闭</button>
            </div>
          </div>
          <div class="sar-picker-body" data-ref="picker-body"></div>
        </div>
      </div>
    </div>
  `;

  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [key, value] of Object.entries(props)) {
        if (value === undefined || value === null) continue;
        if (key === 'className') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'dataset') Object.assign(node.dataset, value);
        else if (key === 'attrs') {
          for (const [attr, attrValue] of Object.entries(value)) {
            if (attrValue === false || attrValue === null || attrValue === undefined) continue;
            if (attrValue === true) node.setAttribute(attr, '');
            else node.setAttribute(attr, String(attrValue));
          }
        } else if (key === 'on') {
          for (const [event, handler] of Object.entries(value)) node.addEventListener(event, handler);
        } else if (key in node) {
          try { node[key] = value; } catch (error) { node.setAttribute(key, String(value)); }
        } else {
          node.setAttribute(key, String(value));
        }
      }
    }
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child);
    }
    return node;
  }

  function makeSelect(options, value, dataset, className = 'sar-select') {
    const select = h('select', { className, dataset });
    for (const [optionValue, label] of options) select.append(h('option', { value: optionValue, text: label }));
    select.value = value;
    return select;
  }

  function makeCheckbox(dataset, checked, labelText, className = 'sar-check') {
    const input = h('input', { type: 'checkbox', dataset });
    input.checked = checked;
    return h('label', { className }, input, labelText ? h('span', { text: labelText }) : null);
  }

  function triggerPlaceholder(kind) {
    if (kind === 'emoticon') return '表情名称，如 steamhappy';
    if (kind === 'sticker') return '贴纸类型，如 AnimationSticker4';
    if (kind === 'any') return '无需填写';
    return '要匹配的文本，如：在吗';
  }

  function replyPlaceholder(kind) {
    if (kind === 'emoticon') return '表情名称，如 steamhappy';
    if (kind === 'sticker') return '贴纸类型，如 AnimationSticker4';
    return '回复的文本，可以换行';
  }

  function repeatPlaceholder(kind) {
    if (kind === 'emoticon') return '表情名称，如 steamhappy';
    if (kind === 'sticker') return '贴纸类型，如 AnimationSticker4';
    return '要持续发送的文本';
  }

  function repeatStatusText(target) {
    const state = repeatSends.get(target.id);
    if (!config.enabled) return '自动回复总开关已关闭。';
    if (!target.enabled) return '当前监听对象已禁用。';
    if (!state || !state.active) {
      if (state?.stopReason) return `已停止：${state.stopReason}`;
      return '未启动';
    }
    const view = findChatViewForTarget(target);
    if (!view) return '目标聊天标签页已关闭，持续发送将在下一次检查时停止。';
    if (!formatReply(target.repeatSend)) return '持续发送内容为空或格式无效。';
    if (isSendBlocked()) {
      return `Steam 限流冷却中，将在约 ${Math.ceil(sendGateRemainingMs() / 1000)} 秒后自动继续。`;
    }
    if (leadership.supported && !isLeadershipHeld(target.key)) {
      return isLeadershipBlocked(target.key)
        ? '该聊天由另一个窗口负责，本窗口不会发送。'
        : '正在等待跨窗口协调，持续发送任务保持启用。';
    }
    const background = view.active ? '' : '后台';
    if (hasPendingRepeatJob(target.id)) {
      return `${background}持续发送中 · 排队中 · 已发送 ${state.sentCount} 条`;
    }
    const remainingMs = Math.max(0, state.nextAt - Date.now());
    const nextIn = Number((remainingMs / 1000).toFixed(1));
    const last = state.lastSentAt ? ` · 上次 ${formatLogTime(state.lastSentAt)}` : '';
    return `${background}持续发送中 · 下次约 ${nextIn} 秒后 · 已发送 ${state.sentCount} 条${last}`;
  }

  function buildTargetCard(target) {
    const current = getChatInfo();
    const targetCollapsed = target.collapsed === true;
    const card = h('section', {
      className: `sar-target${targetCollapsed ? ' sar-target-collapsed' : ''}`,
      dataset: { targetId: target.id },
      title: target.key,
    });

    const badge = h('span', { className: 'sar-badge sar-badge-current', text: '当前聊天' });
    badge.hidden = !(current.open && current.key === target.key);

    const targetEnabled = makeCheckbox({ model: 'target', target: target.id, field: 'enabled' }, target.enabled, '启用');
    const deleteTarget = h('button', {
      className: 'sar-btn sar-btn-small sar-btn-danger',
      type: 'button',
      text: '删除',
      dataset: { action: 'delete-target', target: target.id },
      title: '删除该聊天和它的所有规则',
    });
    const targetCollapseButton = h('button', {
      className: 'sar-btn sar-btn-small sar-target-collapse',
      type: 'button',
      text: targetCollapsed ? '▸' : '▾',
      title: targetCollapsed ? '展开对话对象' : '收起对话对象',
      'aria-expanded': String(!targetCollapsed),
      dataset: { action: 'toggle-target-collapse', target: target.id },
    });
    const head = h(
      'div',
      { className: 'sar-target-head' },
      h('div', { className: 'sar-target-title' }, targetCollapseButton, h('span', { className: 'sar-target-name', text: target.name || '未命名聊天' }), badge),
      h('div', { className: 'sar-target-actions' }, targetEnabled, deleteTarget),
    );
    const targetBody = h('div', { className: 'sar-target-body', hidden: targetCollapsed });
    card.append(head, targetBody);

    const cooldownInput = h('input', {
      className: 'sar-number',
      type: 'number',
      min: 0,
      max: 60,
      step: 0.5,
      value: String(Number((target.cooldownMs / 1000).toFixed(2))),
      dataset: { model: 'target', target: target.id, field: 'cooldownSeconds' },
      title: '两次发送之间的最小间隔（自动回复和持续发送共用）',
    });
    targetBody.append(
      h('div', { className: 'sar-target-cooldown' },
        h('span', { text: '回复冷却' }),
        cooldownInput,
        h('span', { text: '秒' }),
        h('span', { className: 'sar-hint-inline', text: '自动回复与持续发送至少间隔这么久；建议不低于 2 秒' }),
      ),
    );
    const burstCheckbox = makeCheckbox(
      { model: 'target', target: target.id, field: 'mergeBursts' },
      target.mergeBursts,
      '连发保护',
      'sar-check sar-check-inline',
    );
    targetBody.append(
      h('div', { className: 'sar-target-cooldown' },
        burstCheckbox,
        h('span', { className: 'sar-hint-inline', text: '短时间连续消息合并为一轮触发，避免刷屏和 Steam 限流' }),
      ),
    );

    const repeatActive = repeatSends.get(target.id)?.active === true;
    const repeatToggle = h('button', {
      className: `sar-btn sar-btn-small sar-repeat-toggle${repeatActive ? ' sar-btn-danger' : ' sar-btn-primary'}`,
      type: 'button',
      text: repeatActive ? '停止持续发送' : '开始持续发送',
      dataset: { action: 'toggle-repeat-send', target: target.id },
      title: '按固定间隔重复发送这条内容',
    });
    const repeatKind = makeSelect(
      REPLY_KIND_OPTIONS,
      target.repeatSend.kind,
      { model: 'repeat', target: target.id, field: 'kind' },
      'sar-select',
    );
    const repeatValue = h('input', {
      className: 'sar-input',
      type: 'text',
      value: target.repeatSend.value,
      placeholder: repeatPlaceholder(target.repeatSend.kind),
      dataset: { model: 'repeat', target: target.id, field: 'value' },
      title: '表情填名称，贴纸填类型',
    });
    const repeatInterval = h('input', {
      className: 'sar-number',
      type: 'number',
      min: REPEAT_MIN_INTERVAL_MS / 1000,
      max: REPEAT_MAX_INTERVAL_MS / 1000,
      step: 0.1,
      value: String(repeatSeconds(target.repeatSend.intervalMs)),
      dataset: { model: 'repeat', target: target.id, field: 'intervalSeconds' },
      title: '每次持续发送之间的最小间隔',
    });
    const repeatStatus = h('div', {
      className: 'sar-repeat-status',
      text: repeatStatusText(target),
    });
    const repeatCollapsed = target.repeatSend.collapsed === true;
    const repeatCollapseButton = h('button', {
      className: 'sar-btn sar-btn-small sar-repeat-collapse',
      type: 'button',
      text: repeatCollapsed ? '▸' : '▾',
      title: repeatCollapsed ? '展开持续发送' : '收起持续发送',
      'aria-expanded': String(!repeatCollapsed),
      dataset: { action: 'toggle-repeat-collapse', target: target.id },
    });
    const repeatValueLineValue = h('div', { className: 'sar-line-value' }, repeatKind, repeatValue);
    if (target.repeatSend.kind !== 'text') {
      repeatValueLineValue.append(
        h('button', {
          className: 'sar-btn sar-btn-small',
          type: 'button',
          text: '选择',
          title: '自动扫描 Steam 表情包并选择',
          dataset: { action: 'open-picker', target: target.id, scope: 'repeat' },
        }),
      );
    }
    const repeatBody = h('div', { className: 'sar-repeat-body', hidden: repeatCollapsed },
      h('div', { className: 'sar-line' },
        h('span', { className: 'sar-line-label', text: '内容' }),
        repeatValueLineValue,
      ),
      h('div', { className: 'sar-line' },
        h('span', { className: 'sar-line-label', text: '间隔' }),
        repeatInterval,
        h('span', { className: 'sar-hint-inline', text: `秒（最低 ${REPEAT_MIN_INTERVAL_MS / 1000} 秒）` }),
      ),
      h('div', {
        className: 'sar-hint',
        text: '按固定间隔重复发送。在 Steam 客户端多标签页中切换聊天后会在后台继续，关闭该聊天标签页或刷新窗口才会停止；被 Steam 限流或发送失败时会暂停，冷却结束后自动继续。',
      }),
      repeatStatus,
    );
    targetBody.append(
      h('div', { className: `sar-repeat${repeatCollapsed ? ' sar-repeat-collapsed' : ''}` },
        h('div', { className: 'sar-repeat-head' },
          h('div', { className: 'sar-repeat-head-main' },
            repeatCollapseButton,
            h('span', { className: 'sar-repeat-title', text: '持续发送' }),
          ),
          repeatToggle,
        ),
        repeatBody,
      ),
    );

    const rulesEl = h('div', { className: 'sar-rules' });
    target.rules.forEach((rule, index) => rulesEl.append(buildRuleCard(target, rule, index)));
    if (!target.rules.length) {
      rulesEl.append(h('div', { className: 'sar-hint', text: '还没有规则，点下面的按钮添加一条。' }));
    }
    targetBody.append(rulesEl);
    targetBody.append(
      h('button', {
        className: 'sar-btn sar-target-add-rule',
        type: 'button',
        text: '+ 添加规则',
        dataset: { action: 'add-rule', target: target.id },
      }),
    );

    return card;
  }

  function buildRuleCard(target, rule, index) {
    const trigger = rule.trigger;
    const reply = rule.reply;
    const baseDataset = { model: 'rule', target: target.id, rule: rule.id };

    const enabledCheckbox = makeCheckbox({ ...baseDataset, field: 'enabled' }, rule.enabled, '启用');
    const card = h('div', {
      className: `sar-rule${rule.collapsed ? ' sar-rule-collapsed' : ''}`,
      dataset: { ruleId: rule.id },
    });
    const collapseButton = h('button', {
      className: 'sar-btn sar-btn-small sar-rule-collapse',
      type: 'button',
      text: rule.collapsed ? '▸' : '▾',
      title: rule.collapsed ? '展开规则' : '收起规则',
      'aria-expanded': String(!rule.collapsed),
      dataset: { action: 'toggle-rule-collapse', target: target.id, rule: rule.id },
    });
    const nameInput = h('input', {
      className: 'sar-input sar-rule-name',
      type: 'text',
      maxLength: 120,
      spellcheck: false,
      value: rule.name || '',
      placeholder: `规则 ${index + 1}`,
      title: '规则名称',
      'aria-label': '规则名称',
      dataset: { ...baseDataset, field: 'name' },
    });
    card.append(
      h('div', { className: 'sar-rule-head' },
        h('div', { className: 'sar-rule-head-main' }, collapseButton, nameInput),
        h('div', { className: 'sar-rule-head-actions' },
          enabledCheckbox,
          h('button', {
            className: 'sar-btn sar-btn-small sar-btn-danger',
            type: 'button',
            text: '删除',
            dataset: { action: 'delete-rule', target: target.id, rule: rule.id },
          }),
        ),
      ),
    );
    const body = h('div', { className: 'sar-rule-body', hidden: rule.collapsed });
    card.append(body);

    const triggerKind = makeSelect(TRIGGER_KIND_OPTIONS, trigger.kind, { ...baseDataset, scope: 'trigger', field: 'kind' });
    const triggerKindLine = h('div', { className: 'sar-line' },
      h('span', { className: 'sar-line-label', text: '收到' }),
      triggerKind,
    );
    if (trigger.kind === 'text') {
      triggerKindLine.append(
        makeSelect(MODE_OPTIONS, trigger.mode, { ...baseDataset, scope: 'trigger', field: 'mode' }),
        makeCheckbox({ ...baseDataset, scope: 'trigger', field: 'ignoreCase' }, trigger.ignoreCase, '忽略大小写', 'sar-check sar-check-inline'),
      );
    } else if (trigger.kind === 'any') {
      triggerKindLine.append(
        h('span', { className: 'sar-hint-inline', text: '对方发来的任何新消息都触发' }),
      );
    }
    body.append(triggerKindLine);

    if (trigger.kind !== 'any') {
      const triggerInput = h('input', {
        className: 'sar-input',
        type: 'text',
        spellcheck: false,
        value: trigger.value,
        placeholder: triggerPlaceholder(trigger.kind),
        dataset: { ...baseDataset, scope: 'trigger', field: 'value' },
      });
      const triggerValueLine = h('div', { className: 'sar-line' },
        h('span', { className: 'sar-line-label' }),
        h('div', { className: 'sar-line-value' }, triggerInput),
      );
      if (trigger.kind !== 'text') {
        triggerValueLine.querySelector('.sar-line-value').append(
          h('button', {
            className: 'sar-btn sar-btn-small',
            type: 'button',
            text: '选择',
            title: '自动扫描 Steam 表情包并选择',
            dataset: { action: 'open-picker', target: target.id, rule: rule.id, scope: 'trigger' },
          }),
        );
      }
      body.append(triggerValueLine);
    }

    const replyKind = makeSelect(REPLY_KIND_OPTIONS, reply.kind, { ...baseDataset, scope: 'reply', field: 'kind' });
    body.append(
      h('div', { className: 'sar-line' },
        h('span', { className: 'sar-line-label', text: '回复' }),
        replyKind,
      ),
    );

    const replyControl = reply.kind === 'text'
      ? h('textarea', {
          className: 'sar-textarea',
          rows: 2,
          spellcheck: false,
          value: reply.value,
          placeholder: replyPlaceholder(reply.kind),
          dataset: { ...baseDataset, scope: 'reply', field: 'value' },
        })
      : h('input', {
          className: 'sar-input',
          type: 'text',
          spellcheck: false,
          value: reply.value,
          placeholder: replyPlaceholder(reply.kind),
          dataset: { ...baseDataset, scope: 'reply', field: 'value' },
        });
    const replyValueLine = h('div', { className: 'sar-line' },
      h('span', { className: 'sar-line-label' }),
      h('div', { className: 'sar-line-value' }, replyControl),
    );
    if (reply.kind !== 'text') {
      replyValueLine.querySelector('.sar-line-value').append(
        h('button', {
          className: 'sar-btn sar-btn-small',
          type: 'button',
          text: '选择',
          title: '自动扫描 Steam 表情包并选择',
          dataset: { action: 'open-picker', target: target.id, rule: rule.id, scope: 'reply' },
        }),
      );
    }
    body.append(replyValueLine);

    return card;
  }

  function renderTargets() {
    if (!ui.targetsEl) return;
    const fragment = document.createDocumentFragment();
    if (!config.targets.length) {
      fragment.append(h('div', { className: 'sar-empty', text: '还没有监听对象。先在 Steam 里打开要自动回复的聊天，再点上面的「选择当前聊天」。' }));
    } else {
      for (const target of config.targets) fragment.append(buildTargetCard(target));
    }
    ui.targetsEl.replaceChildren(fragment);
    refreshStatusUI();
  }

  function formatLogTime(timestamp) {
    const date = new Date(timestamp);
    const pad = (value) => String(value).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function renderLogs() {
    if (!ui.logsEl) return;
    const nearBottom = ui.logsEl.scrollHeight - ui.logsEl.scrollTop - ui.logsEl.clientHeight < 40;
    const fragment = document.createDocumentFragment();
    if (!logs.length) {
      fragment.append(h('div', { className: 'sar-hint', text: '暂无日志。' }));
    } else {
      for (const entry of logs.slice(-MAX_LOGS)) {
        fragment.append(
          h('div', { className: `sar-log sar-log-${entry.status}` },
            h('span', { className: 'sar-log-time', text: formatLogTime(entry.t) }),
            h('span', { className: 'sar-log-text', text: entry.text }),
          ),
        );
      }
    }
    ui.logsEl.replaceChildren(fragment);
    if (nearBottom) ui.logsEl.scrollTop = ui.logsEl.scrollHeight;
  }

  function showNotice(text, kind = 'info') {
    if (!ui.noticeEl) return;
    ui.noticeEl.textContent = text;
    ui.noticeEl.className = `sar-notice${kind === 'ok' || kind === 'error' ? ` ${kind}` : ''}`;
    ui.noticeEl.hidden = false;
    if (ui.noticeTimer) clearTimeout(ui.noticeTimer);
    ui.noticeTimer = setTimeout(() => {
      ui.noticeTimer = null;
      if (ui.noticeEl) ui.noticeEl.hidden = true;
    }, 5000);
  }

  function renderAllUI() {
    if (!ui.shadow) return;
    if (ui.globalCheckbox) ui.globalCheckbox.checked = config.enabled === true;
    renderTargets();
    renderLogs();
    refreshStatusUI();
  }

  function refreshStatusUI() {
    if (!ui.shadow || !ui.host) return;
    const info = getChatInfo();
    const target = info.open ? findTargetByKey(info.key) : null;
    const globalOn = config.enabled === true;
    const sendBlocked = isSendBlocked();
    const sendBlockSeconds = sendBlocked ? Math.ceil(sendGateRemainingMs() / 1000) : 0;
    const follower = Boolean(globalOn && target && target.enabled && info.open &&
      leadership.supported && !isLeadershipHeld(info.key) && isLeadershipBlocked(info.key));
    const armed = Boolean(globalOn && target && target.enabled && info.open && !follower && !sendBlocked);

    if (ui.fabDot) {
      ui.fabDot.classList.toggle('armed', armed);
      ui.fabDot.classList.toggle('wait', globalOn && !armed);
    }
    if (ui.fab) {
      if (!globalOn) {
        ui.fab.title = '自动回复：已暂停；当前聊天未监听';
      } else if (sendBlocked) {
        ui.fab.title = `自动回复：已开启；Steam 限流冷却中（剩余 ${sendBlockSeconds} 秒）`;
      } else if (follower) {
        ui.fab.title = '自动回复：已开启；当前聊天由另一个窗口负责';
      } else {
        ui.fab.title = `自动回复：已开启；当前聊天${armed ? '正在监听' : '未监听'}`;
      }
    }
    if (ui.globalCheckbox) ui.globalCheckbox.checked = globalOn;
    if (ui.globalText) ui.globalText.textContent = globalOn ? '已开启' : '已暂停';

    if (ui.currentEl) {
      if (!info.open) {
        ui.currentEl.textContent = '当前聊天：未打开聊天';
        ui.currentEl.title = '';
      } else {
        let status = '未监听';
        if (!globalOn) status = '总开关已暂停';
        else if (!target) status = '未加入监听';
        else if (!target.enabled) status = '该聊天已禁用';
        else if (sendBlocked) status = `Steam 限流冷却中（剩余 ${sendBlockSeconds} 秒）`;
        else if (follower) status = '由另一个窗口负责';
        else status = '监听中';
        ui.currentEl.textContent = `当前聊天：${info.name || info.title || '未命名'} · ${status}`;
        ui.currentEl.title = info.key;
      }
    }

    for (const card of ui.shadow.querySelectorAll('.sar-target')) {
      const targetId = card.dataset.targetId;
      const cardTarget = findTargetById(targetId);
      const repeatState = repeatSends.get(targetId);
      const isCurrent = Boolean(info.open && cardTarget && cardTarget.key === info.key);
      card.classList.toggle('is-current', isCurrent);
      const badge = card.querySelector('.sar-badge-current');
      if (badge) badge.hidden = !isCurrent;

      const repeatButton = card.querySelector('.sar-repeat-toggle');
      if (repeatButton) {
        const active = repeatState?.active === true;
        repeatButton.className = `sar-btn sar-btn-small sar-repeat-toggle ${active ? 'sar-btn-danger' : 'sar-btn-primary'}`;
        repeatButton.textContent = active ? '停止持续发送' : '开始持续发送';
      }
      const repeatStatus = card.querySelector('.sar-repeat-status');
      if (repeatStatus && cardTarget) {
        const repeatGateBlocked = repeatState?.active === true && isSendBlocked();
        repeatStatus.textContent = repeatStatusText(cardTarget);
        repeatStatus.classList.toggle('is-active', repeatState?.active === true && !repeatGateBlocked);
        repeatStatus.classList.toggle('is-warning',
          Boolean(repeatState?.stopReason) || repeatGateBlocked);
      }
    }
  }

  function updateFloatingPosition() {
    if (!ui.host) return;
    const composer = findComposer();
    if (!composer.textarea) return;
    const rect = composer.textarea.getBoundingClientRect();
    const bottom = clamp(window.innerHeight - rect.top + 10, 64, 130);
    ui.host.style.setProperty('--sar-bottom', `${Math.round(bottom)}px`);
  }

  function togglePanel(force) {
    if (!ui.panel) return;
    ui.panelOpen = force === undefined ? !ui.panelOpen : Boolean(force);
    ui.panel.hidden = !ui.panelOpen;
    if (ui.panelOpen) {
      renderTargets();
      renderLogs();
      refreshStatusUI();
    }
  }

  const PICKER_EMOJI_ICON_SIGNATURE = 'M18 3C15.0333 3 12.1332 3.87973';
  const PICKER_STICKER_ICON_SIGNATURE = 'M8 4C5.79086 4 4 5.79086 4 8V27';
  const PICKER_EMOJI_BUTTON_LABELS = new Set([
    '表情包', '表情', 'emoticons', 'emoticon', 'emoji', 'emojis', 'stickers', 'sticker',
    'emoji & stickers', 'stickers & emoticons', 'emoticons & stickers', 'stickers & emoji',
    'stickers and emoticons', 'emoticons and stickers',
  ]);
  const PICKER_EMOTICON_TAB_LABELS = new Set([
    '表情', 'emoticons', 'emoticon', 'emoji', 'emojis', 'émoticônes', 'emoticonos',
    'emoticonos', 'emoticones', 'emotikony', 'смайлики', 'эмоции', '이모티콘', 'エモティコン',
    '絵文字', 'อีโมติคอน', 'biểu tượng cảm xúc',
  ]);
  const PICKER_STICKER_TAB_LABELS = new Set([
    '贴纸', '貼紙', '貼圖', 'stickers', 'sticker', 'figurinhas', 'figuritas', 'pegatinas',
    'adesivos', 'aufkleber', 'autocollants', 'adesivi', 'наклейки', 'çıkartmalar', 'naklejki',
    'nhãn dán', 'สติกเกอร์', '스티커', 'ステッカー',
  ]);
  const PICKER_SCAN_TIMING = {
    openSettleMs: 150,
    panelWaitIntervalMs: 100,
    panelWaitTries: 35,
    tabSettleMs: 300,
    tabPollMs: 200,
    tabStableChecks: 3,
    tabMaxPolls: 14,
    closeFocusDelayMs: 40,
    closeWaitIntervalMs: 50,
    closeWaitTries: 10,
  };
  const pickerScanCache = new Map();
  const pickerScanState = {
    scanning: false,
    promise: null,
    autoSucceeded: false,
    lastError: '',
  };

  function normalizePickerLabel(value) {
    return String(value ?? '').trim().toLowerCase();
  }

  function pickerHasSvgSignature(element, signature) {
    if (!element) return false;
    return Array.from(element.querySelectorAll('svg path')).some((svgPath) =>
      String(svgPath.getAttribute('d') || '').includes(signature),
    );
  }

  function pickerButtonLabel(button) {
    return normalizePickerLabel(
      button.getAttribute('title') || button.getAttribute('aria-label') || button.textContent || '',
    );
  }

  function pickerTabLabel(tab) {
    return normalizePickerLabel(tab.getAttribute('title') || tab.textContent || '');
  }

  function findSteamEmojiButton() {
    const composer = findComposer();
    if (!composer.textarea) return null;
    const seen = new Set();
    const candidates = [];
    let scope = composer.container || composer.textarea.parentElement;
    for (let depth = 0; scope && depth < 4; depth += 1) {
      for (const button of $$page('button', scope)) {
        if (seen.has(button)) continue;
        seen.add(button);
        if (!isElementVisible(button) || button.disabled) continue;
        candidates.push(button);
      }
      scope = scope.parentElement;
    }
    const labelMatch = candidates.find((button) => PICKER_EMOJI_BUTTON_LABELS.has(pickerButtonLabel(button)));
    if (labelMatch) return labelMatch;
    return candidates.find((button) => pickerHasSvgSignature(button, PICKER_EMOJI_ICON_SIGNATURE)) || null;
  }

  function isPickerEmoticonTab(tab) {
    return PICKER_EMOTICON_TAB_LABELS.has(pickerTabLabel(tab)) ||
      pickerHasSvgSignature(tab, PICKER_EMOJI_ICON_SIGNATURE);
  }

  function isPickerStickerTab(tab) {
    return PICKER_STICKER_TAB_LABELS.has(pickerTabLabel(tab)) ||
      pickerHasSvgSignature(tab, PICKER_STICKER_ICON_SIGNATURE);
  }

  function getSteamEmojiTabInfo() {
    const tabSpans = $$page('span[title]').filter((span) => {
      if (!isElementVisible(span) || !span.querySelector('svg')) return false;
      return Boolean(pickerTabLabel(span));
    });
    const emoticonTab = tabSpans.find(isPickerEmoticonTab) || null;
    const stickerTab = tabSpans.find(isPickerStickerTab) || null;
    if (!emoticonTab && !stickerTab) return null;
    const reference = emoticonTab || stickerTab;
    let panelRoot = null;
    for (let node = reference.parentElement; node; node = node.parentElement) {
      if (node.getAttribute('role') === 'button' || !node.hasAttribute('tabindex')) continue;
      const tabsInNode = Array.from(node.querySelectorAll('span[title]')).filter((span) => {
        return isElementVisible(span) && span.querySelector('svg');
      });
      if (tabsInNode.length >= 2) {
        panelRoot = node;
        break;
      }
    }
    if (!panelRoot) return null;
    const tabs = Array.from(panelRoot.querySelectorAll('span[title]')).filter((span) => {
      return isElementVisible(span) && span.querySelector('svg');
    });
    return { panelRoot, tabs, emoticonTab, stickerTab };
  }

  function countVisiblePickerPanelItems(panelRoot) {
    if (!panelRoot) return 0;
    let count = 0;
    for (const img of $$page('img', panelRoot)) {
      if (!isElementVisible(img)) continue;
      const src = img.currentSrc || img.src || '';
      if (/\/economy\/(?:emoticon(?:large)?|sticker)\//i.test(src)) count += 1;
    }
    return count;
  }

  async function waitForSteamEmojiItemsToSettle() {
    await sleep(PICKER_SCAN_TIMING.tabSettleMs);
    let previous = -1;
    let stable = 0;
    for (let attempt = 0; attempt < PICKER_SCAN_TIMING.tabMaxPolls; attempt += 1) {
      const info = getSteamEmojiTabInfo();
      if (!info) break;
      const count = countVisiblePickerPanelItems(info.panelRoot);
      if (count > 0 && count === previous) {
        stable += 1;
        if (stable >= PICKER_SCAN_TIMING.tabStableChecks) return;
      } else {
        stable = 0;
      }
      previous = count;
      await sleep(PICKER_SCAN_TIMING.tabPollMs);
    }
  }

  function getDeepActiveElement() {
    let active = document.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    return active;
  }

  async function closeSteamEmojiPanel(previousFocus) {
    const info = getSteamEmojiTabInfo();
    if (!info || !info.panelRoot) return;
    const panelRoot = info.panelRoot;
    let restoreTarget = previousFocus && previousFocus.isConnected && !previousFocus.disabled &&
      !panelRoot.contains(previousFocus) ? previousFocus : null;
    const relatedTarget = restoreTarget || document.body;
    try {
      panelRoot.dispatchEvent(new FocusEvent('focusout', {
        bubbles: true,
        cancelable: true,
        relatedTarget,
      }));
    } catch (error) {
      panelRoot.dispatchEvent(new Event('focusout', { bubbles: true, cancelable: true }));
    }
    for (let attempt = 0; attempt < PICKER_SCAN_TIMING.closeWaitTries; attempt += 1) {
      if (!getSteamEmojiTabInfo()) {
        const active = getDeepActiveElement();
        if (restoreTarget && (!active || active === document.body || active === document.documentElement)) {
          try {
            restoreTarget.focus();
          } catch (error) {
            // Ignore a focus target that disappeared while the panel closed.
          }
        }
        return;
      }
      await sleep(PICKER_SCAN_TIMING.closeWaitIntervalMs);
    }
    panelRoot.focus();
    await sleep(PICKER_SCAN_TIMING.closeFocusDelayMs);
    if (restoreTarget) {
      try {
        restoreTarget.focus();
      } catch (error) {
        restoreTarget = null;
      }
    }
    const active = getDeepActiveElement();
    if (active === panelRoot || panelRoot.contains(active)) panelRoot.blur();
    for (let attempt = 0; attempt < PICKER_SCAN_TIMING.closeWaitTries; attempt += 1) {
      if (!getSteamEmojiTabInfo()) return;
      await sleep(PICKER_SCAN_TIMING.closeWaitIntervalMs);
    }
    if (getSteamEmojiTabInfo()) {
      panelRoot.focus();
      panelRoot.blur();
    }
  }

  async function waitForSteamEmojiTabs() {
    for (let attempt = 0; attempt < PICKER_SCAN_TIMING.panelWaitTries; attempt += 1) {
      const info = getSteamEmojiTabInfo();
      if (info) return info;
      await sleep(PICKER_SCAN_TIMING.panelWaitIntervalMs);
    }
    return null;
  }

  function cachePickerItems(items) {
    for (const item of items) {
      if (!item || (item.kind !== 'emoticon' && item.kind !== 'sticker')) continue;
      pickerScanCache.set(`${item.kind}:${item.name.toLowerCase()}`, item);
    }
  }

  function getPickerItems(kind) {
    const items = new Map();
    for (const item of scanPickerItems()) {
      if (item.kind === kind) items.set(`${item.kind}:${item.name.toLowerCase()}`, item);
    }
    for (const item of pickerScanCache.values()) {
      const key = `${item.kind}:${item.name.toLowerCase()}`;
      if (item.kind === kind && !items.has(key)) items.set(key, item);
    }
    return Array.from(items.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  async function scanSteamEmojiPanel() {
    const previousFocus = getDeepActiveElement();
    await sleep(PICKER_SCAN_TIMING.openSettleMs);
    let info = getSteamEmojiTabInfo();
    if (!info) {
      const emojiButton = findSteamEmojiButton();
      if (!emojiButton) throw new Error('找不到 Steam 表情包按钮');
      emojiButton.click();
      info = await waitForSteamEmojiTabs();
      if (!info) throw new Error('Steam 表情包面板没有打开');
    }
    try {
      const hasBothTargets = Boolean(info.emoticonTab && info.stickerTab);
      if (hasBothTargets) {
        for (const kind of ['emoticon', 'sticker']) {
          const fresh = getSteamEmojiTabInfo();
          if (!fresh) break;
          const tab = kind === 'emoticon' ? fresh.emoticonTab : fresh.stickerTab;
          if (!tab) continue;
          tab.click();
          await waitForSteamEmojiItemsToSettle();
          cachePickerItems(scanPickerItems());
        }
      } else {
        const tabCount = info.tabs.length;
        for (let index = 0; index < tabCount; index += 1) {
          const fresh = getSteamEmojiTabInfo();
          if (!fresh) break;
          const tab = fresh.tabs[index] || null;
          if (!tab) continue;
          tab.click();
          await waitForSteamEmojiItemsToSettle();
          cachePickerItems(scanPickerItems());
        }
      }
      return true;
    } finally {
      await closeSteamEmojiPanel(previousFocus);
    }
  }

  function startPickerAutoScan() {
    if (pickerScanState.promise) return pickerScanState.promise;
    if (!ui.pickerCtx) return Promise.resolve(false);
    pickerScanState.scanning = true;
    pickerScanState.lastError = '';
    renderPicker();
    const task = (async () => {
      try {
        await scanSteamEmojiPanel();
        pickerScanState.autoSucceeded = true;
        pickerScanState.lastError = '';
        return true;
      } catch (error) {
        pickerScanState.lastError = error instanceof Error ? error.message : String(error);
        return false;
      } finally {
        pickerScanState.scanning = false;
        pickerScanState.promise = null;
        if (!ui.modal.hidden && ui.pickerCtx) renderPicker();
      }
    })();
    pickerScanState.promise = task;
    return task;
  }

  function scanPickerItems() {
    const items = new Map();
    for (const img of $$page('img')) {
      const src = img.currentSrc || img.src || '';
      if (!src) continue;
      const stickerMatch = src.match(/\/economy\/sticker\/([^/?#]+)/i);
      if (stickerMatch) {
        const type = cleanStickerType(safeDecode(stickerMatch[1]));
        if (!type) continue;
        const key = `sticker:${type.toLowerCase()}`;
        if (!items.has(key)) items.set(key, { kind: 'sticker', name: type, src });
        continue;
      }
      const emoticonMatch = src.match(/\/economy\/emoticon(?:large)?\/([^/?#]+)/i);
      if (emoticonMatch) {
        const name = cleanEmoticonName(safeDecode(emoticonMatch[1])) ||
          cleanEmoticonName(img.getAttribute('alt') || img.getAttribute('title') || '');
        if (!name) continue;
        const key = `emoticon:${name.toLowerCase()}`;
        if (!items.has(key)) items.set(key, { kind: 'emoticon', name, src });
      }
    }
    return Array.from(items.values()).sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'emoticon' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  function openPicker(dataset) {
    const target = findTargetById(dataset.target);
    if (!target) return;
    const scope = dataset.scope === 'repeat' ? 'repeat' : dataset.scope === 'reply' ? 'reply' : 'trigger';
    let rule = null;
    let kind = '';
    if (scope === 'repeat') {
      kind = target.repeatSend.kind;
    } else {
      rule = target.rules.find((item) => item.id === dataset.rule) || null;
      if (!rule) return;
      kind = scope === 'trigger' ? rule.trigger.kind : rule.reply.kind;
    }
    if (kind !== 'emoticon' && kind !== 'sticker') return;
    ui.pickerCtx = { targetId: target.id, ruleId: rule ? rule.id : null, scope, kind };
    renderPicker();
    ui.modal.hidden = false;
    if (!pickerScanState.autoSucceeded && !pickerScanState.scanning) {
      startPickerAutoScan();
    }
  }

  function closePicker() {
    ui.modal.hidden = true;
    ui.pickerCtx = null;
    ui.pickerBody.replaceChildren();
  }

  function renderPicker() {
    const context = ui.pickerCtx;
    if (!context) return;
    const target = findTargetById(context.targetId);
    if (!target) {
      closePicker();
      return;
    }
    if (context.scope === 'repeat') {
      if (target.repeatSend.kind !== context.kind) {
        closePicker();
        return;
      }
    } else {
      const rule = target.rules.find((item) => item.id === context.ruleId);
      if (!rule) {
        closePicker();
        return;
      }
    }
    const items = getPickerItems(context.kind);
    ui.pickerTitle.textContent = `${context.kind === 'emoticon' ? '选择表情' : '选择贴纸'}（${items.length}）`;
    if (ui.pickerRescan) {
      ui.pickerRescan.disabled = pickerScanState.scanning;
      ui.pickerRescan.textContent = pickerScanState.scanning ? '扫描中…' : '重新扫描';
    }
    const noteParts = [context.kind === 'emoticon' ? '名称不带冒号。' : '请选择自己拥有的贴纸。'];
    if (pickerScanState.scanning) {
      noteParts.push('正在自动打开 Steam 表情包，扫描「表情」和「贴纸」两个分类，完成后会自动关闭面板。');
    } else if (pickerScanState.lastError) {
      noteParts.push(`自动扫描 Steam 表情包失败（${truncate(pickerScanState.lastError, 140)}）。可点「重新扫描」重试，也可从聊天记录中选择或手动填写。`);
    } else if (pickerScanState.autoSucceeded) {
      noteParts.push('已自动扫描 Steam 表情包，并合并聊天记录中的项目；新增表情或贴纸后可点「重新扫描」。');
    } else {
      noteParts.push('打开选择器时会自动扫描 Steam 表情包中的「表情」和「贴纸」。');
    }
    const fragment = document.createDocumentFragment();
    fragment.append(h('div', {
      className: `sar-picker-note${pickerScanState.lastError && !pickerScanState.scanning ? ' sar-picker-warn' : ''}`,
      text: noteParts.join(' '),
    }));

    if (!items.length) {
      if (!pickerScanState.scanning) {
        fragment.append(h('div', {
          className: 'sar-picker-empty',
          text: pickerScanState.autoSucceeded
            ? (context.kind === 'emoticon'
              ? 'Steam 表情包和当前聊天记录中没有找到表情；也可以手动填写表情名称。'
              : 'Steam 表情包和当前聊天记录中没有找到贴纸；也可以手动填写贴纸类型。')
            : (context.kind === 'emoticon'
              ? '没有扫描到表情。仍可点「重新扫描」重试，或手动填写表情名称。'
              : '没有扫描到贴纸。仍可点「重新扫描」重试，或手动填写贴纸类型。'),
        }));
      }
    } else {
      for (const item of items) {
        const button = h('button', {
          className: 'sar-picker-item',
          type: 'button',
          title: item.name,
          on: {
            click: () => {
              applyPickerSelection(item.name);
            },
          },
        },
          h('img', { src: item.src, alt: item.name, draggable: false, loading: 'lazy' }),
          h('span', { text: context.kind === 'emoticon' ? `:${item.name}:` : item.name }),
        );
        fragment.append(button);
      }
    }
    ui.pickerBody.replaceChildren(fragment);
  }

  function applyPickerSelection(name) {
    const context = ui.pickerCtx;
    if (!context) return;
    const target = findTargetById(context.targetId);
    if (!target) {
      closePicker();
      return;
    }
    if (context.scope === 'repeat') {
      target.repeatSend.value = name;
    } else {
      const rule = target.rules.find((item) => item.id === context.ruleId);
      if (!rule) {
        closePicker();
        return;
      }
      if (context.scope === 'trigger') rule.trigger.value = name;
      else rule.reply.value = name;
    }
    saveConfigNow();
    closePicker();
    renderTargets();
    showNotice('已填入选择的内容。', 'ok');
  }

  function addCurrentChat() {
    const info = getChatInfo();
    if (!info.open) {
      showNotice('当前没有打开的聊天。请先在 Steam 中打开目标聊天。', 'error');
      return;
    }
    if (!info.key || info.key === 'name:') {
      showNotice('暂时无法识别当前聊天，请稍后再试。', 'error');
      return;
    }
    if (findTargetByKey(info.key)) {
      showNotice('当前聊天已经在监听列表里了。');
      return;
    }
    const name = info.name || info.title || info.key;
    const target = normalizeTarget({ key: info.key, name, rules: [createRule()] });
    config.targets.push(target);
    saveConfigNow();
    renderTargets();
    showNotice(`已选择聊天：${name}。请填写规则，再打开自动回复总开关。`, 'ok');
  }

  function deleteTarget(targetId) {
    const index = config.targets.findIndex((target) => target.id === targetId);
    if (index < 0) return;
    stopRepeatSend(targetId, '监听对象已删除');
    const [removed] = config.targets.splice(index, 1);
    saveConfigNow();
    renderTargets();
    showNotice(`已删除监听对象：${removed.name || removed.key}`);
  }

  function addRule(targetId) {
    const target = findTargetById(targetId);
    if (!target) return;
    target.rules.push(createRule());
    saveConfigNow();
    renderTargets();
  }

  function deleteRule(targetId, ruleId) {
    const target = findTargetById(targetId);
    if (!target) return;
    const index = target.rules.findIndex((rule) => rule.id === ruleId);
    if (index < 0) return;
    target.rules.splice(index, 1);
    saveConfigNow();
    renderTargets();
  }

  function applyModelUpdate(element) {
    const dataset = element.dataset;
    if (!dataset.model) return { rerender: false };
    const getValue = () => element.type === 'checkbox' ? Boolean(element.checked) : element.value;

    if (dataset.model === 'global') {
      if (dataset.field === 'enabled') {
        config.enabled = Boolean(element.checked);
        if (!config.enabled) stopAllRepeatSends('自动回复总开关已关闭');
      }
      return { rerender: false, status: true };
    }

    if (dataset.model === 'target') {
      const target = findTargetById(dataset.target);
      if (!target) return { rerender: false };
      if (dataset.field === 'enabled') {
        target.enabled = Boolean(element.checked);
        if (!target.enabled) stopRepeatSend(target.id, '监听对象已禁用');
      } else if (dataset.field === 'cooldownSeconds') {
        const seconds = Number.parseFloat(element.value);
        target.cooldownMs = clamp(Number.isFinite(seconds) ? seconds * 1000 : 0, 0, 60000);
      } else if (dataset.field === 'mergeBursts') {
        target.mergeBursts = Boolean(element.checked);
      }
      return { rerender: false, status: true };
    }

    if (dataset.model === 'repeat') {
      const target = findTargetById(dataset.target);
      if (!target) return { rerender: false };
      if (dataset.field === 'kind') {
        if (isValidReplyKind(element.value)) target.repeatSend.kind = element.value;
        return { rerender: true };
      }
      if (dataset.field === 'value') {
        target.repeatSend.value = String(element.value);
        return { rerender: false, status: true };
      }
      if (dataset.field === 'intervalSeconds') {
        const seconds = Number.parseFloat(element.value);
        const ms = Number.isFinite(seconds) ? seconds * 1000 : REPEAT_DEFAULT_INTERVAL_MS;
        target.repeatSend.intervalMs = Math.round(clamp(ms, REPEAT_MIN_INTERVAL_MS, REPEAT_MAX_INTERVAL_MS));
        return { rerender: false, status: true };
      }
      return { rerender: false };
    }

    if (dataset.model === 'rule') {
      const target = findTargetById(dataset.target);
      const rule = target ? target.rules.find((item) => item.id === dataset.rule) : null;
      if (!rule) return { rerender: false };
      if (dataset.field === 'enabled') {
        rule.enabled = Boolean(element.checked);
        return { rerender: false, status: true };
      }
      if (dataset.field === 'name') {
        rule.name = String(element.value || '').slice(0, 120);
        return { rerender: false, status: false };
      }
      const scope = dataset.scope === 'reply' ? 'reply' : 'trigger';
      const section = rule[scope];
      if (!section) return { rerender: false };
      if (dataset.field === 'kind') {
        const valid = scope === 'trigger' ? isValidTriggerKind(element.value) : isValidReplyKind(element.value);
        if (valid) section.kind = element.value;
        return { rerender: true };
      }
      if (scope === 'trigger' && dataset.field === 'mode') {
        section.mode = element.value === 'equals' ? 'equals' : 'contains';
        return { rerender: false };
      }
      if (scope === 'trigger' && dataset.field === 'ignoreCase') {
        section.ignoreCase = Boolean(element.checked);
        return { rerender: false };
      }
      if (dataset.field === 'value') {
        section.value = String(getValue());
        return { rerender: false };
      }
      return { rerender: false };
    }

    return { rerender: false };
  }

  function onUiClick(event) {
    const target = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!target) return;
    const action = target.dataset.action;
    if (action === 'toggle-panel') togglePanel();
    else if (action === 'add-current') addCurrentChat();
    else if (action === 'delete-target') deleteTarget(target.dataset.target);
    else if (action === 'toggle-target-collapse') {
      const targetOwner = findTargetById(target.dataset.target);
      if (targetOwner) {
        targetOwner.collapsed = !targetOwner.collapsed;
        saveConfigNow();
        renderTargets();
      }
    }
    else if (action === 'add-rule') addRule(target.dataset.target);
    else if (action === 'delete-rule') deleteRule(target.dataset.target, target.dataset.rule);
    else if (action === 'toggle-rule-collapse') {
      const ruleOwner = findTargetById(target.dataset.target);
      const rule = ruleOwner ? ruleOwner.rules.find((item) => item.id === target.dataset.rule) : null;
      if (rule) {
        rule.collapsed = !rule.collapsed;
        saveConfigNow();
        renderTargets();
      }
    }
    else if (action === 'toggle-repeat-collapse') {
      const repeatOwner = findTargetById(target.dataset.target);
      if (repeatOwner) {
        repeatOwner.repeatSend.collapsed = !repeatOwner.repeatSend.collapsed;
        saveConfigNow();
        renderTargets();
      }
    }
    else if (action === 'open-picker') openPicker(target.dataset);
    else if (action === 'picker-close') closePicker();
    else if (action === 'picker-rescan') startPickerAutoScan();
    else if (action === 'clear-logs') clearLogs();
    else if (action === 'toggle-repeat-send') {
      const targetId = target.dataset.target;
      if (repeatSends.get(targetId)?.active) {
        stopRepeatSend(targetId, '');
        showNotice('已停止持续发送。');
      } else {
        startRepeatSend(targetId).then((started) => {
          if (started) showNotice('已开始持续发送；在 Steam 客户端多标签页中切换聊天会继续，Steam 限流或发送失败时会暂停并在冷却后自动继续。', 'ok');
        }).catch((error) => {
          showNotice(`启动持续发送失败：${error instanceof Error ? error.message : error}`, 'error');
        });
      }
    }
    else if (action === 'export-config') {
      ui.ioEl.value = JSON.stringify(config, null, 2);
      ui.ioEl.focus();
      ui.ioEl.select();
      showNotice('配置已写入文本框，可复制保存。', 'ok');
    } else if (action === 'import-config') {
      const text = ui.ioEl.value.trim();
      if (!text) {
        showNotice('文本框是空的。', 'error');
        return;
      }
      try {
        const raw = JSON.parse(text);
        if (!raw || typeof raw !== 'object' || !Array.isArray(raw.targets)) throw new Error('格式不正确');
        stopAllRepeatSends('配置已重新导入');
        config = normalizeConfig(raw);
        config.enabled = false;
        saveConfigNow();
        renderAllUI();
        showNotice('配置已导入。总开关已暂停，请检查后再开启。', 'ok');
      } catch (error) {
        showNotice('导入失败：请粘贴有效的配置 JSON。', 'error');
      }
    }
  }

  function onUiInput(event) {
    const element = event.target;
    if (!(element instanceof Element)) return;
    if (!element.dataset || !element.dataset.model) return;
    if (element.tagName === 'SELECT' || element.type === 'checkbox') return;
    applyModelUpdate(element);
    scheduleSave();
    refreshStatusUI();
  }

  function onUiChange(event) {
    const element = event.target;
    if (!(element instanceof Element)) return;
    if (!element.dataset || !element.dataset.model) return;
    const result = applyModelUpdate(element);
    saveConfigNow();
    if (element.dataset.model === 'target' && element.dataset.field === 'cooldownSeconds') {
      const target = findTargetById(element.dataset.target);
      if (target) element.value = String(Number((target.cooldownMs / 1000).toFixed(2)));
    }
    if (element.dataset.model === 'repeat' && element.dataset.field === 'intervalSeconds') {
      const target = findTargetById(element.dataset.target);
      if (target) element.value = String(repeatSeconds(target.repeatSend.intervalMs));
    }
    if (result.rerender) renderTargets();
    else refreshStatusUI();
  }

  function onUiKeydown(event) {
    if (event.key === 'Escape' && ui.modal && !ui.modal.hidden) {
      closePicker();
    }
  }

  function buildUI() {
    if (ui.host) return;
    const host = document.createElement('div');
    host.id = 'steam-auto-reply-root';
    // 把关键定位信息同时写在宿主元素的行内样式上，避免被 Steam 页面上的通用 div 规则覆盖。
    host.style.cssText = [
      'position: fixed',
      'inset: 0',
      'z-index: 2147483000',
      'pointer-events: none',
      'font-family: "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", sans-serif',
      'font-size: 12px',
      'line-height: 1.45',
      'color-scheme: dark',
    ].join(';');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<style>${STYLE_TEXT}</style>${MARKUP_TEXT}`;

    ui.host = host;
    ui.shadow = shadow;
    ui.fab = shadow.querySelector('.sar-fab');
    ui.fabDot = shadow.querySelector('[data-ref="fab-dot"]');
    ui.panel = shadow.querySelector('[data-ref="panel"]');
    ui.globalCheckbox = shadow.querySelector('[data-ref="global-enabled"]');
    ui.globalText = shadow.querySelector('[data-ref="global-text"]');
    ui.currentEl = shadow.querySelector('[data-ref="current"]');
    ui.noticeEl = shadow.querySelector('[data-ref="notice"]');
    ui.targetsEl = shadow.querySelector('[data-ref="targets"]');
    ui.logsEl = shadow.querySelector('[data-ref="logs"]');
    ui.modal = shadow.querySelector('[data-ref="picker-modal"]');
    ui.pickerTitle = shadow.querySelector('[data-ref="picker-title"]');
    ui.pickerRescan = shadow.querySelector('[data-ref="picker-rescan"]');
    ui.pickerBody = shadow.querySelector('[data-ref="picker-body"]');
    ui.ioEl = shadow.querySelector('[data-ref="io"]');

    shadow.addEventListener('click', onUiClick);
    shadow.addEventListener('input', onUiInput);
    shadow.addEventListener('change', onUiChange);
    shadow.addEventListener('keydown', onUiKeydown);

    for (const type of ['keydown', 'keypress', 'keyup', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'click', 'dblclick', 'contextmenu', 'wheel', 'input', 'change', 'paste', 'copy', 'cut']) {
      host.addEventListener(type, (event) => event.stopPropagation());
    }

    (document.body || document.documentElement).appendChild(host);
    renderAllUI();
  }

  function hasChatDom() {
    return Boolean(getActiveHistory());
  }

  function ensureMountedUI() {
    if (!hasChatDom()) {
      if (ui.host) ui.host.style.display = 'none';
      return;
    }
    if (!ui.host) buildUI();
    if (ui.host.style.display === 'none') ui.host.style.display = '';
    if (!ui.host.isConnected) (document.body || document.documentElement).appendChild(ui.host);
  }

  // ---------------------------------------------------------------------------
  // 启动
  // ---------------------------------------------------------------------------

  const api = {
    installed: true,
    version: VERSION,
    getConfig: () => JSON.parse(JSON.stringify(config)),
    setConfig: (next) => {
      stopAllRepeatSends('配置已更新');
      config = normalizeConfig(next);
      saveConfigNow();
      renderAllUI();
      return api.getConfig();
    },
    getChatInfo,
    parseMessageElement,
    matchRule,
    formatReply,
    scanPickerItems,
    sendReplyText,
    getLogs: () => logs.slice(),
    getLeadershipState: () => ({
      supported: leadership.supported,
      heldKey: currentHeldLeadershipKey(),
      blockedKey: currentBlockedLeadershipKey(),
      heldKeys: Array.from(leadership.locks.keys()),
      blockedKeys: Array.from(leadership.blockedKeys),
    }),
    getSendGateState: () => ({
      blocked: isSendBlocked(),
      blockedUntil: sendGate.blockedUntil,
      remainingMs: sendGateRemainingMs(),
      failures: sendGate.failures,
    }),
    getRepeatSendStates: () => Array.from(repeatSends.entries()).map(([targetId, state]) => ({
      targetId,
      targetName: state.targetName,
      active: state.active === true,
      sentCount: state.sentCount,
      nextAt: state.nextAt,
      stopReason: state.stopReason,
    })),
  };
  window[GLOBAL_KEY] = api;

  function tick() {
    try {
      ensureMountedUI();
      ensureMonitoring();
      expireSendGateIfNeeded();
      flushDueBursts();
      syncLeadership();
      processRepeatSends();
      syncBackgroundErrorMonitors();
      refreshStatusUI();
      updateFloatingPosition();
    } catch (error) {
      console.warn('[SteamAutoReply] tick error', error);
    }
  }

  function flushStorage() {
    if (saveTimer) saveConfigNow();
    if (logSaveTimer) {
      clearTimeout(logSaveTimer);
      logSaveTimer = null;
    }
    writeJson(LOGS_KEY, logs);
  }

  window.addEventListener('hashchange', tick);
  window.addEventListener('popstate', tick);
  window.addEventListener('storage', (event) => {
    if (event.key !== CONFIG_KEY || !event.newValue) return;
    try {
      config = normalizeConfig(JSON.parse(event.newValue));
      for (const [targetId, state] of Array.from(repeatSends.entries())) {
        if (!state.active) continue;
        const target = findTargetById(targetId);
        if (!config.enabled || !target || !target.enabled) {
          stopRepeatSend(targetId, '配置已在其他窗口更新');
        }
      }
      renderAllUI();
      ensureMonitoring();
      syncLeadership();
      refreshStatusUI();
    } catch (error) {
      console.warn('[SteamAutoReply] 同步其他窗口的配置失败', error);
    }
  });
  window.addEventListener('pagehide', flushStorage);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushStorage();
  });

  tick();
  setInterval(tick, HISTORY_POLL_MS);
})();
