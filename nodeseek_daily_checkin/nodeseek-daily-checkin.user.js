// ==UserScript==
// @name         NodeSeek 每日自动签到
// @namespace    https://github.com/nikoranger/tampermonkey_scripts/tree/main/nodeseek_daily_checkin
// @version      0.1.0
// @description  访问 NodeSeek 时自动签到；支持正常签到（固定 5 个鸡腿）与碰碰运气（随机鸡腿）
// @author       niko
// @license      MIT
// @match        https://www.nodeseek.com/*
// @match        https://nodeseek.com/*
// @run-at       document-idle
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @grant        unsafeWindow
// ==/UserScript==

(function () {
  'use strict';

  const LOG_PREFIX = '[nodeseek-daily-checkin]';
  const STATE_KEY = 'nodeseekDailyCheckin.state.v1';
  const SETTINGS_KEY = 'nodeseekDailyCheckin.settings.v1';
  const ATTENDANCE_PATH = '/api/attendance';
  const AUTO_DELAY_MS = 1500;
  const RETRY_COOLDOWN_MS = 2 * 60 * 1000;
  const LOGGED_OUT_COOLDOWN_MS = 10 * 60 * 1000;
  const REQUEST_TIMEOUT_MS = 15000;
  const RETRY_DELAY_MS = 1500;
  const AUTH_PATHS = new Set([
    '/signin',
    '/signin.html',
    '/signup',
    '/signup.html',
    '/login',
    '/register',
    '/forgot',
    '/reset',
  ]);
  const TERMINAL_STATUSES = new Set(['success', 'already']);
  const COOLDOWN_STATUSES = new Set(['error', 'unavailable']);
  const TOAST_HOST_ID = 'nodeseek-daily-checkin-toast';

  const MODES = Object.freeze({
    normal: { label: '正常签到（固定 5 个鸡腿）', shortLabel: '正常签到', random: false },
    random: { label: '碰碰运气（随机鸡腿）', shortLabel: '碰碰运气', random: true },
  });

  const DEFAULT_SETTINGS = Object.freeze({
    autoCheck: true,
    mode: 'normal',
  });

  let settings = loadSettings();
  let state = loadState();
  let running = false;
  let autoTimer = 0;
  let toastTimer = 0;
  let menuIds = [];

  init();

  function init() {
    refreshMenus();
    scheduleAutoCheck();
  }

  function currentMode() {
    return MODES[settings.mode] || MODES.normal;
  }

  function scheduleAutoCheck(delay = AUTO_DELAY_MS) {
    window.clearTimeout(autoTimer);
    autoTimer = 0;

    if (isChallengePage() || isAuthPage()) return;
    if (!settings.autoCheck) return;
    if (getLoginHint() === false) return;
    if (shouldSkipByState()) return;

    autoTimer = window.setTimeout(() => {
      autoTimer = 0;
      runCheckIn({ manual: false });
    }, delay);
  }

  function shouldSkipByState() {
    const today = shanghaiDateKey();
    if (state.date !== today) return false;
    if (TERMINAL_STATUSES.has(state.status)) return true;
    if (state.status === 'logged-out') {
      return Date.now() - state.lastAttemptAt < LOGGED_OUT_COOLDOWN_MS;
    }
    if (COOLDOWN_STATUSES.has(state.status)) {
      return Date.now() - state.lastAttemptAt < RETRY_COOLDOWN_MS;
    }
    return false;
  }

  function shouldSkipAutoCheck() {
    if (isChallengePage() || isAuthPage()) return true;
    if (getLoginHint() === false) return true;
    return shouldSkipByState();
  }

  async function runCheckIn({ manual }) {
    if (running) {
      if (manual) showToast('正在签到，请稍候。', 'info', 4000);
      return;
    }

    if (!manual && shouldSkipAutoCheck()) return;

    window.clearTimeout(autoTimer);
    autoTimer = 0;
    running = true;

    if (manual) showToast(`正在签到：${currentMode().label}…`, 'info', 0);

    try {
      let result = await checkIn();
      if (result.status === 'error' && result.retryable) {
        await sleep(RETRY_DELAY_MS);
        result = await checkIn();
      }
      saveResult(result);

      const kind = result.status === 'success' || result.status === 'already'
        ? 'success'
        : result.status === 'error'
          ? 'error'
          : result.status === 'logged-out' || result.status === 'unavailable'
            ? 'warn'
            : 'info';

      showToast(result.message, kind, kind === 'error' ? 8000 : 6000);
      if (result.status === 'error') warn(result.message);
    } catch (error) {
      const message = `自动签到失败：${describeError(error)}`;
      saveResult({ status: 'error', message });
      showToast(message, 'error', 8000);
      warn(message, error);
    } finally {
      running = false;
    }
  }

  async function checkIn() {
    const mode = currentMode();
    // random=true 抽取随机奖励；random=false 固定 5 个鸡腿。
    const url = new URL(ATTENDANCE_PATH, location.origin);
    url.searchParams.set('random', String(mode.random));

    let response;
    try {
      response = await fetchWithTimeout(url.href, {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
    } catch (error) {
      return {
        status: 'error',
        retryable: true,
        message: `签到请求未完成：${describeError(error)}`,
      };
    }

    const body = await safeResponseText(response);
    const payload = parseJson(body);

    if (payload) {
      if (payload.success === true || payload.success === 1) {
        return {
          status: 'success',
          message: describeSuccess(mode, payload),
        };
      }

      const serverMessage = normalizeText(payload.message);
      if (isLoggedOutMessage(serverMessage) || response.status === 401) {
        return {
          status: 'logged-out',
          message: '请先登录 NodeSeek；登录后刷新页面即可自动签到。',
        };
      }

      if (isAlreadyCheckedInMessage(serverMessage)) {
        return {
          status: 'already',
          message: serverMessage || '今日已经签到，无需重复操作。',
        };
      }

      return {
        status: 'error',
        retryable: response.status >= 500,
        message: serverMessage || `签到失败（HTTP ${response.status}），请稍后重试。`,
      };
    }

    if (isCloudflareChallenge(body)) {
      return {
        status: 'unavailable',
        message: '站点触发了安全验证，签到请求被拦截；请刷新页面或稍后重试。',
      };
    }

    if (isLoggedOutPage(response, body)) {
      return {
        status: 'logged-out',
        message: '请先登录 NodeSeek；登录后刷新页面即可自动签到。',
      };
    }

    if (!response.ok) {
      return {
        status: 'error',
        retryable: response.status >= 500,
        message: `签到接口返回 HTTP ${response.status}。`,
      };
    }

    return {
      status: 'unavailable',
      message: '签到接口返回了无法识别的内容，站点可能改版或暂时不可用。',
    };
  }

  function describeSuccess(mode, payload) {
    const gain = toFiniteNumber(payload.gain);
    const current = toFiniteNumber(payload.current);
    let message = gain === null
      ? `签到成功（${mode.shortLabel}）`
      : `签到成功，获得 ${gain} 个鸡腿（${mode.shortLabel}）`;
    if (current !== null) message += `，当前共 ${current} 个鸡腿`;
    return `${message}。`;
  }

  function getLoginHint() {
    try {
      const view = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
      const config = view.__config__;
      if (config && typeof config === 'object' && 'user' in config) {
        const user = config.user;
        return Boolean(user && (user.member_id || user.member_name));
      }
    } catch (error) {
      warn('读取页面登录状态失败', error);
    }

    try {
      const top = document.querySelector('header') || document.querySelector('.layui-header');
      if (top) {
        const links = Array.from(top.querySelectorAll('a[href]'));
        if (links.some((link) => isAuthHref(link.getAttribute('href')))) return false;
      }
    } catch (error) {
      warn('读取页面导航失败', error);
    }

    return null;
  }

  function isAuthHref(href) {
    try {
      return AUTH_PATHS.has(new URL(href, location.origin).pathname.toLowerCase());
    } catch (error) {
      return false;
    }
  }

  function isAuthPage() {
    return AUTH_PATHS.has(location.pathname.toLowerCase());
  }

  function isChallengePage() {
    return /请稍候|Just a moment|正在进行安全验证|Attention Required/i.test(document.title || '');
  }

  function isCloudflareChallenge(body) {
    const text = String(body || '');
    if (!text) return false;
    return /cf-chl|cf-browser-verification|__cf_chl|Just a moment|正在进行安全验证/i.test(text);
  }

  function isLoggedOutPage(response, body) {
    if (response.status === 401) return true;

    try {
      const path = new URL(response.url || '/', location.origin).pathname.toLowerCase();
      if (AUTH_PATHS.has(path)) return true;
    } catch (error) {
      warn('解析签到响应地址失败', error);
    }

    const text = htmlToText(body);
    return /请先登录|请登录后|未登录|登录状态已失效|登录已过期/.test(text);
  }

  function isLoggedOutMessage(message) {
    return /请先登录|请登录后|未登录|登录状态已失效|登录已过期/.test(String(message || ''));
  }

  function isAlreadyCheckedInMessage(message) {
    return /已(?:经)?签到|签到过了|重复签到|不能重复签到|今日.{0,6}已签到/.test(String(message || ''));
  }

  function parseJson(text) {
    try {
      const data = JSON.parse(text);
      return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
    } catch (error) {
      return null;
    }
  }

  function toFiniteNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function htmlToText(html) {
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      for (const element of doc.querySelectorAll('script, style, noscript')) element.remove();
      return normalizeText(doc.body ? doc.body.textContent : '');
    } catch (error) {
      return '';
    }
  }

  function normalizeText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
  }

  async function fetchWithTimeout(input, init) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      return await fetch(input, Object.assign({}, init, { signal: controller.signal }));
    } finally {
      window.clearTimeout(timer);
    }
  }

  async function safeResponseText(response) {
    try {
      return await response.text();
    } catch (error) {
      warn('读取响应内容失败', error);
      return '';
    }
  }

  function describeError(error) {
    if (error && error.name === 'AbortError') return '请求超时';
    if (error && error.message) return error.message;
    return '网络异常';
  }

  function sleep(milliseconds) {
    return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
  }

  function saveResult(result) {
    state = {
      date: shanghaiDateKey(),
      status: result.status,
      message: result.message,
      lastAttemptAt: Date.now(),
    };
    gmSet(STATE_KEY, state);
  }

  function loadState() {
    const stored = gmGet(STATE_KEY, {});
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return emptyState();
    return {
      date: typeof stored.date === 'string' ? stored.date : '',
      status: typeof stored.status === 'string' ? stored.status : '',
      message: typeof stored.message === 'string' ? stored.message : '',
      lastAttemptAt: Number.isFinite(stored.lastAttemptAt) ? stored.lastAttemptAt : 0,
    };
  }

  function emptyState() {
    return { date: '', status: '', message: '', lastAttemptAt: 0 };
  }

  function loadSettings() {
    const stored = gmGet(SETTINGS_KEY, {});
    const result = Object.assign({}, DEFAULT_SETTINGS);
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      if (typeof stored.autoCheck === 'boolean') result.autoCheck = stored.autoCheck;
      if (stored.mode === 'normal' || stored.mode === 'random') result.mode = stored.mode;
    }
    return result;
  }

  function saveSettings() {
    gmSet(SETTINGS_KEY, settings);
  }

  function gmGet(key, fallback) {
    try {
      if (typeof GM_getValue === 'function') return GM_getValue(key, fallback);
    } catch (error) {
      warn('读取油猴存储失败', error);
    }

    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch (error) {
      return fallback;
    }
  }

  function gmSet(key, value) {
    try {
      if (typeof GM_setValue === 'function') {
        GM_setValue(key, value);
        return;
      }
    } catch (error) {
      warn('写入油猴存储失败', error);
    }

    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (error) {
      warn('写入本地存储失败', error);
    }
  }

  function refreshMenus() {
    unregisterMenus();
    registerMenu(`自动签到：${settings.autoCheck ? '开' : '关'}（点击切换）`, toggleAutoCheck);
    registerMenu(
      `签到方式：正常签到（固定 5 个鸡腿）${settings.mode === 'normal' ? '（当前）' : ''}`,
      () => setMode('normal')
    );
    registerMenu(
      `签到方式：碰碰运气（随机鸡腿）${settings.mode === 'random' ? '（当前）' : ''}`,
      () => setMode('random')
    );
    registerMenu(`立即签到（${currentMode().shortLabel}）`, () => runCheckIn({ manual: true }));
    registerMenu('查看今日签到状态', showStatus);
  }

  function registerMenu(label, handler) {
    try {
      if (typeof GM_registerMenuCommand !== 'function') return;
      const id = GM_registerMenuCommand(label, handler);
      if (id !== undefined && id !== null) menuIds.push(id);
    } catch (error) {
      warn('注册油猴菜单失败', error);
    }
  }

  function unregisterMenus() {
    for (const id of menuIds) {
      try {
        if (typeof GM_unregisterMenuCommand === 'function') {
          GM_unregisterMenuCommand(id);
        }
      } catch (error) {
        warn('移除油猴菜单失败', error);
      }
    }
    menuIds = [];
  }

  function setMode(mode) {
    if (!MODES[mode]) return;
    if (settings.mode === mode) {
      showToast(`当前签到方式已是：${MODES[mode].label}。`, 'info', 3500);
      return;
    }

    settings.mode = mode;
    saveSettings();
    refreshMenus();
    showToast(`签到方式已切换为：${MODES[mode].label}。`, 'success', 4000);
  }

  function toggleAutoCheck() {
    settings.autoCheck = !settings.autoCheck;
    saveSettings();
    refreshMenus();
    window.clearTimeout(autoTimer);
    autoTimer = 0;

    if (settings.autoCheck) {
      showToast('自动签到已开启。', 'success', 3500);
      scheduleAutoCheck(300);
    } else {
      showToast('自动签到已关闭，仍可从油猴菜单手动签到。', 'info', 4500);
    }
  }

  function showStatus() {
    const modeLabel = currentMode().label;

    if (state.date !== shanghaiDateKey()) {
      if (getLoginHint() === false) {
        showToast(`当前未登录 NodeSeek；登录后刷新页面即可自动签到。当前方式：${modeLabel}。`, 'warn', 6500);
        return;
      }
      const hint = settings.autoCheck ? '今日尚未签到，自动签到已开启。' : '自动签到已关闭，今日尚未签到。';
      showToast(`${hint}当前方式：${modeLabel}。`, 'info', 6500);
      return;
    }

    const time = formatTime(state.lastAttemptAt);
    const message = state.message || statusLabel(state.status);
    showToast(`${message}${time ? `（检查于 ${time}）` : ''}`, statusKind(state.status), 6500);
  }

  function statusLabel(status) {
    switch (status) {
      case 'success':
        return '今日签到成功。';
      case 'already':
        return '今日已经签到。';
      case 'logged-out':
        return '当前登录状态无效，请重新登录。';
      case 'error':
        return '上次签到失败。';
      case 'unavailable':
        return '签到接口暂时不可用。';
      default:
        return '今日尚未签到。';
    }
  }

  function statusKind(status) {
    if (status === 'success' || status === 'already') return 'success';
    if (status === 'error') return 'error';
    if (status === 'logged-out' || status === 'unavailable') return 'warn';
    return 'info';
  }

  function formatTime(timestamp) {
    if (!timestamp) return '';
    try {
      return new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(new Date(timestamp));
    } catch (error) {
      return '';
    }
  }

  function shanghaiDateKey(date = new Date()) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(date);
      const values = {};
      for (const part of parts) values[part.type] = part.value;
      return `${values.year}-${values.month}-${values.day}`;
    } catch (error) {
      return new Date(date.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
    }
  }

  function showToast(message, kind = 'info', duration = 5000) {
    let host = document.getElementById(TOAST_HOST_ID);
    if (host && !host.shadowRoot) {
      host.remove();
      host = null;
    }
    if (!host) {
      host = document.createElement('div');
      host.id = TOAST_HOST_ID;
      host.style.cssText = [
        'all: initial',
        'position: fixed',
        'right: 18px',
        'bottom: 18px',
        'z-index: 2147483647',
        'display: block',
      ].join(';');
      (document.body || document.documentElement).appendChild(host);

      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `
        <style>
          :host { all: initial; }
          .card {
            --accent: #3a8f5a;
            box-sizing: border-box;
            width: min(380px, calc(100vw - 28px));
            display: grid;
            grid-template-columns: 8px minmax(0, 1fr) auto;
            gap: 12px;
            align-items: start;
            padding: 13px 14px;
            border: 1px solid rgba(255, 255, 255, .12);
            border-radius: 12px;
            background: #202124;
            color: #f5f5f5;
            box-shadow: 0 12px 38px rgba(0, 0, 0, .3);
            font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans SC", sans-serif;
          }
          .card[data-kind="warn"] { --accent: #d99a32; }
          .card[data-kind="error"] { --accent: #d95d5d; }
          .dot {
            width: 8px;
            height: 8px;
            margin-top: 6px;
            border-radius: 50%;
            background: var(--accent);
            box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent);
          }
          .body { min-width: 0; }
          .title {
            display: block;
            margin-bottom: 2px;
            color: #fff;
            font-size: 12px;
            font-weight: 700;
            letter-spacing: .04em;
          }
          .message {
            display: block;
            overflow-wrap: anywhere;
            color: #d9d9d9;
          }
          .actions {
            display: flex;
            align-items: center;
            gap: 7px;
            padding-top: 1px;
          }
          .open {
            color: #a8d9b8;
            text-decoration: none;
            white-space: nowrap;
          }
          .open:hover { text-decoration: underline; }
          .close {
            appearance: none;
            width: 24px;
            height: 24px;
            padding: 0;
            border: 0;
            border-radius: 6px;
            background: transparent;
            color: #a9a9a9;
            cursor: pointer;
            font: 18px/24px sans-serif;
          }
          .close:hover { background: rgba(255, 255, 255, .08); color: #fff; }
          @media (max-width: 520px) {
            .card { width: calc(100vw - 28px); }
          }
        </style>
        <section class="card" role="status" aria-live="polite" data-kind="info">
          <span class="dot" aria-hidden="true"></span>
          <div class="body">
            <strong class="title">NodeSeek 自动签到</strong>
            <span class="message"></span>
          </div>
          <div class="actions">
            <a class="open" target="_blank" rel="noopener noreferrer">站点首页</a>
            <button class="close" type="button" aria-label="关闭通知">×</button>
          </div>
        </section>
      `;
      root.querySelector('.close').addEventListener('click', (event) => {
        event.stopPropagation();
        hideToast();
      });
    }

    const root = host.shadowRoot;
    const card = root.querySelector('.card');
    const messageElement = root.querySelector('.message');
    const action = root.querySelector('.open');
    card.dataset.kind = kind;
    messageElement.textContent = message;
    action.href = new URL('/', location.origin).href;

    window.clearTimeout(toastTimer);
    host.style.display = 'block';
    if (duration > 0) {
      toastTimer = window.setTimeout(hideToast, duration);
    }
  }

  function hideToast() {
    const host = document.getElementById(TOAST_HOST_ID);
    if (host) host.style.display = 'none';
  }

  function warn(...args) {
    console.warn(LOG_PREFIX, ...args);
  }
})();
