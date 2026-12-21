// ==UserScript==
// @name         YouTube 视频直链解析与下载
// @namespace    https://github.com/nikoranger/tampermonkey_scripts/tree/main/youtube_downloader
// @version      0.1.0
// @description  在 YouTube 视频页解析网页播放器下发的格式列表，按分辨率/编码/大小列出直链，提供下载、复制与打开入口；音视频分离格式需自行合并
// @author       niko
// @license      MIT
// @match        https://www.youtube.com/*
// @match        https://m.youtube.com/*
// @run-at       document-idle
// @noframes
// @connect      googlevideo.com
// @connect      *.googlevideo.com
// @connect      www.youtube.com
// @connect      youtube.com
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        GM_download
// @grant        GM_setClipboard
// ==/UserScript==

/*
 * 功能边界
 * --------
 * 本脚本只在「当前浏览器里已经能正常播放的 YouTube 页面」上工作：
 *   1. 读取网页播放器自身拿到的播放数据（player response），拿到它下发的格式列表与直链；
 *   2. 把格式按「完整视频（含音轨）」「视频轨」「音频轨」分组，列出分辨率、编码、大小；
 *   3. 提供下载（GM_download）、复制直链、在新标签页打开三种入口。
 *
 * 它不会：
 *   - 绕过登录、年龄验证、会员、地区限制或任何付费门槛；
 *   - 破解 DRM（YouTube 点播内容本身没有 DRM，但租赁/购买影片不在支持范围）；
 *   - 把视频地址或页面数据发送给任何第三方服务，所有解析都在浏览器本地完成；
 *   - 修改页面播放行为，下载得到的文件与网页播放器使用的是同一批直链。
 *
 * 已知限制：
 *   - 网页端只下发 720p 及以下的「音视频合一」流（通常只有 360p），1080p 以上是纯视频轨，
 *     不带声音，需要与音频轨合并（面板底部给出了 ffmpeg 命令）；
 *   - 直播、首播、服务端自适应（SABR）会话，以及部分需要签名解密的格式可能拿不到直链；
 *     脚本内置了尽力而为的签名解析，失败时该条目会被隐藏并给出提示；
 *   - 直链由当前会话生成，通常数小时内有效，过期后重新点击「重新解析」即可刷新。
 *
 * 请仅下载你有权保存的内容（自己的作品、已授权素材、公共领域内容等），
 * 并遵守目标站点的使用条款与所在地法律。
 */

(function () {
  'use strict';

  const LOG_PREFIX = '[yt-downloader]';
  const SETTINGS_KEY = 'ytDownloader.settings.v1';
  const HOST_ID = 'yt-downloader-host';
  const NATIVE_ENTRY_ID = 'yt-downloader-native-entry';
  const API_BASE = 'https://www.youtube.com';
  const PLAYER_WAIT_MS = 4000;
  const ENTRY_POLL_MS = 1500;
  const TOAST_MS = 2600;

  const DEFAULT_SETTINGS = Object.freeze({
    entry: 'auto',    // auto：优先播放器控制栏按钮；fab：只用悬浮按钮
    showEntry: true,
    debug: false,
  });

  const pageWin = (function () {
    try {
      return typeof unsafeWindow !== 'undefined' && unsafeWindow ? unsafeWindow : window;
    } catch (e) {
      return window;
    }
  })();

  let settings = loadSettings();
  let hostEl = null;
  let shadowEl = null;
  let panelEl = null;
  let bodyEl = null;
  let toastEl = null;
  let fabEl = null;
  let nativeEntry = null;
  let toastTimer = 0;
  let lastHref = location.href;

  const state = {
    seq: 0,
    formats: [],
    bestAudio: null,
    meta: { title: '', videoId: '' },
    jsCache: new Map(),
  };

  /* ============================================================
   * 设置与日志
   * ============================================================ */

  function loadSettings() {
    try {
      const saved = typeof GM_getValue === 'function' ? GM_getValue(SETTINGS_KEY, null) : null;
      return Object.assign({}, DEFAULT_SETTINGS, saved || {});
    } catch (e) {
      return Object.assign({}, DEFAULT_SETTINGS);
    }
  }

  function saveSettings() {
    try {
      if (typeof GM_setValue === 'function') GM_setValue(SETTINGS_KEY, settings);
    } catch (e) { /* 忽略存储异常 */ }
  }

  function log() {
    if (!settings.debug) return;
    try { console.log.apply(console, [LOG_PREFIX].concat([].slice.call(arguments))); } catch (e) {}
  }

  function warn() {
    try { console.warn.apply(console, [LOG_PREFIX].concat([].slice.call(arguments))); } catch (e) {}
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  /* ============================================================
   * 纯工具函数（与 DOM 无关）
   * ============================================================ */

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!isFinite(n) || n <= 0) return '大小未知';
    const units = ['B', 'KB', 'MB', 'GB'];
    let value = n;
    let index = 0;
    while (value >= 1024 && index < units.length - 1) {
      value = value / 1024;
      index++;
    }
    const digits = (index === 0 || value >= 100) ? 0 : 1;
    return value.toFixed(digits) + ' ' + units[index];
  }

  function formatDuration(seconds) {
    const total = Math.round(Number(seconds) || 0);
    if (total <= 0) return '';
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
    const ss = String(s).padStart(2, '0');
    return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
  }

  function sanitizeFilename(name) {
    const cleaned = String(name || '')
      .replace(/[\u0000-\u001f<>:"/\\|?*]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[\s.]+|[\s.]+$/g, '');
    return cleaned.slice(0, 140) || 'youtube-video';
  }

  function parseCodecs(mimeType) {
    const mime = String(mimeType || '');
    const quoted = /codecs\s*=\s*"([^"]+)"/i.exec(mime);
    const plain = quoted ? quoted[1] : (/codecs\s*=\s*([^;\s]+)/i.exec(mime) || [])[1];
    if (!plain) return [];
    return plain.split(',').map(function (item) { return item.trim(); }).filter(Boolean);
  }

  function codecLabel(mimeType) {
    const codecs = parseCodecs(mimeType);
    for (let i = 0; i < codecs.length; i++) {
      const codec = codecs[i];
      if (/^avc1|^avc3/i.test(codec)) return 'H.264';
      if (/^vp09|^vp9/i.test(codec)) return 'VP9';
      if (/^av01/i.test(codec)) return 'AV1';
      if (/^mp4a/i.test(codec)) return 'AAC';
      if (/^opus/i.test(codec)) return 'Opus';
      if (/^vorbis/i.test(codec)) return 'Vorbis';
    }
    return '未知编码';
  }

  function containerLabel(mimeType) {
    const mime = String(mimeType || '');
    if (/mp4/i.test(mime)) return 'MP4';
    if (/webm/i.test(mime)) return 'WebM';
    if (/3gpp/i.test(mime)) return '3GP';
    return '未知容器';
  }

  function extensionOf(mimeType, kind) {
    const mime = String(mimeType || '');
    if (/^audio\/mp4/i.test(mime)) return '.m4a';
    if (/^audio\/webm/i.test(mime)) return '.webm';
    if (/^video\/mp4/i.test(mime)) return '.mp4';
    if (/3gpp/i.test(mime)) return '.3gp';
    if (/^video\/webm/i.test(mime)) return '.webm';
    return kind === 'audio' ? '.m4a' : '.mp4';
  }

  function parseHeight(label) {
    const m = /(\d+)\s*p/i.exec(String(label || ''));
    return m ? Number(m[1]) : 0;
  }

  function itemSize(item) {
    if (item.contentLength > 0) return item.contentLength;
    if (item.bitrate > 0 && item.durationMs > 0) return item.bitrate * item.durationMs / 8000;
    return 0;
  }

  function itemLabel(item) {
    if (item.kind === 'audio') {
      const kbps = Math.round((item.bitrate || 0) / 1000);
      return kbps > 0 ? kbps + ' kbps' : '音频';
    }
    if (item.height > 0) {
      const fps = item.fps > 40 ? ' ' + Math.round(item.fps) + 'fps' : '';
      return item.height + 'p' + fps;
    }
    return item.qualityLabel || ('itag ' + item.itag);
  }

  /* ============================================================
   * 页面数据读取
   * ============================================================ */

  function getVideoIdFromUrl() {
    try {
      const url = new URL(location.href);
      if (!/(^|\.)youtube\.com$/.test(url.hostname)) return null;
      const v = url.searchParams.get('v');
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
      const m = /^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/.exec(url.pathname);
      return m ? m[1] : null;
    } catch (e) {
      return null;
    }
  }

  function isVideoPage() {
    return !!getVideoIdFromUrl();
  }

  function readPlayerResponseSync() {
    const ids = ['movie_player', 'player'];
    for (let i = 0; i < ids.length; i++) {
      const el = document.getElementById(ids[i]);
      if (el && typeof el.getPlayerResponse === 'function') {
        try {
          const response = el.getPlayerResponse();
          if (response && response.videoDetails && response.videoDetails.videoId) return response;
        } catch (e) { /* 播放器尚未初始化 */ }
      }
    }
    try {
      const response = pageWin.ytInitialPlayerResponse;
      if (response && response.videoDetails && response.videoDetails.videoId) return response;
    } catch (e) { /* 页面变量不可访问 */ }
    return null;
  }

  function readYtcfg(name) {
    try {
      const cfg = pageWin.ytcfg;
      if (cfg) {
        if (typeof cfg.get === 'function') {
          const value = cfg.get(name);
          if (value !== undefined && value !== null) return value;
        }
        if (cfg.data_ && cfg.data_[name] !== undefined) return cfg.data_[name];
      }
    } catch (e) { /* 忽略 */ }
    const pattern = new RegExp('"' + name + '"\\s*:\\s*"([^"]+)"');
    const scripts = document.scripts;
    for (let i = 0; i < scripts.length; i++) {
      const text = scripts[i].textContent || '';
      if (text.length > 30000 || text.indexOf(name) < 0) continue;
      const m = pattern.exec(text);
      if (m) return m[1];
    }
    return null;
  }

  function requestInnertube(videoId) {
    return new Promise(function (resolve) {
      if (typeof GM_xmlhttpRequest !== 'function') {
        resolve(null);
        return;
      }
      const key = readYtcfg('INNERTUBE_API_KEY');
      const clientVersion = readYtcfg('INNERTUBE_CLIENT_VERSION') || readYtcfg('INNERTUBE_CONTEXT_CLIENT_VERSION');
      if (!key || !clientVersion) {
        resolve(null);
        return;
      }
      const payload = {
        videoId: videoId,
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: clientVersion,
            hl: readYtcfg('HL') || 'en',
            gl: readYtcfg('GL') || 'US',
            userAgent: navigator.userAgent,
            originalUrl: location.href,
            platform: 'DESKTOP',
          },
          user: { lockedSafetyMode: false },
          request: { useSsl: true },
        },
        playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
        contentCheckOk: true,
        racyCheckOk: true,
      };
      GM_xmlhttpRequest({
        method: 'POST',
        url: API_BASE + '/youtubei/v1/player?key=' + encodeURIComponent(key) + '&prettyPrint=false',
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify(payload),
        timeout: 15000,
        onload: function (response) {
          try {
            const data = JSON.parse(response.responseText);
            resolve(data && data.videoDetails ? data : null);
          } catch (e) {
            resolve(null);
          }
        },
        onerror: function () { resolve(null); },
        ontimeout: function () { resolve(null); },
      });
    });
  }

  async function loadPlayerResponse(videoIdHint) {
    const deadline = Date.now() + PLAYER_WAIT_MS;
    while (Date.now() < deadline) {
      const response = readPlayerResponseSync();
      if (response && (!videoIdHint || response.videoDetails.videoId === videoIdHint)) return response;
      await sleep(200);
    }
    const fallback = readPlayerResponseSync();
    if (fallback) return fallback;
    if (!videoIdHint) return null;
    return await requestInnertube(videoIdHint);
  }

  function describePlayability(status) {
    const code = status && status.status;
    if (!code || code === 'OK') return '';
    if (code === 'LOGIN_REQUIRED') {
      return '该视频需要登录、会员或通过年龄验证后才能播放，脚本不会绕开这些限制。';
    }
    if (code === 'UNPLAYABLE') return '该视频当前不可播放（地区限制、私享或已删除）。';
    if (code === 'LIVE_STREAM_OFFLINE') return '直播尚未开始或已经结束。';
    if (code === 'ERROR') return '播放器返回错误，请刷新页面后重试。';
    return '播放状态异常：' + code + (status.reason ? '（' + status.reason + '）' : '');
  }

  /* ============================================================
   * 播放器脚本与签名解密
   * ============================================================ */

  function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function skipStringLiteral(source, index) {
    const quote = source[index];
    let i = index + 1;
    while (i < source.length) {
      const ch = source[i];
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) return i;
      i++;
    }
    return source.length - 1;
  }

  function findBlockEnd(source, openIndex) {
    if (source[openIndex] !== '{') return -1;
    let depth = 0;
    for (let i = openIndex; i < source.length; i++) {
      const ch = source[i];
      if (ch === '"' || ch === "'" || ch === '`') {
        i = skipStringLiteral(source, i);
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  function findFunctionBody(source, name) {
    const escaped = escapeRegExp(name);
    const patterns = [
      new RegExp('[^A-Za-z0-9_$.]' + escaped + '\\s*=\\s*function\\s*\\([^)]*\\)\\s*\\{'),
      new RegExp('function\\s+' + escaped + '\\s*\\([^)]*\\)\\s*\\{'),
    ];
    for (let i = 0; i < patterns.length; i++) {
      const m = patterns[i].exec(source);
      if (!m) continue;
      const open = source.indexOf('{', m.index + m[0].length - 1);
      if (open < 0) continue;
      const end = findBlockEnd(source, open);
      if (end < 0) continue;
      return source.slice(open + 1, end);
    }
    return null;
  }

  function findObjectMemberBody(source, objectName, methodName) {
    const obj = escapeRegExp(objectName);
    const method = escapeRegExp(methodName);
    const patterns = [
      new RegExp('[^A-Za-z0-9_$.]' + obj + '\\s*\\.\\s*' + method + '\\s*=\\s*function\\s*\\([^)]*\\)\\s*\\{'),
      new RegExp('[^A-Za-z0-9_$.]' + method + '\\s*:\\s*function\\s*\\([^)]*\\)\\s*\\{'),
    ];
    for (let i = 0; i < patterns.length; i++) {
      const m = patterns[i].exec(source);
      if (!m) continue;
      const open = source.indexOf('{', m.index + m[0].length - 1);
      if (open < 0) continue;
      const end = findBlockEnd(source, open);
      if (end < 0) continue;
      return source.slice(open + 1, end);
    }
    return null;
  }

  function classifyHelper(body) {
    if (!body) return null;
    if (/\.reverse\s*\(\s*\)/.test(body)) return { op: 'reverse' };
    const splice = /\.splice\s*\(\s*0\s*,\s*(?:[A-Za-z0-9_$]+|(\d+))\s*\)/.exec(body);
    if (splice) return { op: 'splice', arg: splice[1] ? Number(splice[1]) : null };
    const slice = /\.slice\s*\(\s*0\s*,\s*(?:[A-Za-z0-9_$]+|(\d+))\s*\)/.exec(body);
    if (slice) return { op: 'slice', arg: slice[1] ? Number(slice[1]) : null };
    if (/\[0\]\s*=\s*[A-Za-z0-9_$]+\s*\[\s*[A-Za-z0-9_$]+\s*%\s*[A-Za-z0-9_$]+\.length\s*\]/.test(body)) {
      return { op: 'swapFromArg' };
    }
    const swaps = body.match(/[A-Za-z0-9_$]+\[(\d+)\]\s*=\s*[A-Za-z0-9_$]+\[(\d+)\]/g);
    if (swaps && swaps.length) {
      const pairs = [];
      for (let i = 0; i < swaps.length; i++) {
        const m = /\[(\d+)\]\s*=\s*[A-Za-z0-9_$]+\[(\d+)\]/.exec(swaps[i]);
        if (m) pairs.push([Number(m[1]), Number(m[2])]);
      }
      if (pairs.length) return { op: 'swap', pairs: pairs };
    }
    return null;
  }

  function classifyStatement(source, statement) {
    if (!statement) return null;
    if (/\.reverse\s*\(\s*\)/.test(statement)) return { op: 'reverse' };
    const splice = /\.splice\s*\(\s*0\s*,\s*(\d+)\s*\)/.exec(statement);
    if (splice) return { op: 'splice', arg: Number(splice[1]) };
    const slice = /\.slice\s*\(\s*0\s*,\s*(\d+)\s*\)/.exec(statement);
    if (slice) return { op: 'slice', arg: Number(slice[1]) };
    const inlineSwap = /\[0\]\s*=\s*[A-Za-z0-9_$]+\s*\[\s*(\d+)\s*%\s*[A-Za-z0-9_$]+\.length\s*\]/.exec(statement);
    if (inlineSwap) return { op: 'swap', pairs: [[0, Number(inlineSwap[1])]] };

    const helperCall = /([A-Za-z0-9_$]{1,4})\.([A-Za-z0-9_$]{1,8})\s*\(\s*[A-Za-z0-9_$]+\s*(?:,\s*([A-Za-z0-9_$]+))?\s*\)/.exec(statement);
    if (!helperCall) return null;
    const body = findObjectMemberBody(source, helperCall[1], helperCall[2]);
    const op = classifyHelper(body);
    if (!op) return null;
    const rawArg = helperCall[3];
    const arg = rawArg && /^\d+$/.test(rawArg) ? Number(rawArg) : null;
    if (op.op === 'swapFromArg') {
      if (arg == null) return null;
      return { op: 'swap', pairs: [[0, arg]] };
    }
    if ((op.op === 'splice' || op.op === 'slice') && arg != null) op.arg = arg;
    return op;
  }

  function looksLikeSignatureFunction(body) {
    if (!body) return false;
    if (body.indexOf('.split("")') < 0) return false;
    if (body.indexOf('.join("")') < 0) return false;
    return body.split(';').length >= 3;
  }

  function extractSignatureOps(source) {
    const candidates = [];
    const named = /(?:\.set\s*\(\s*"signature"\s*,\s*|\.sig\s*\|\|\s*|\.signature\s*=\s*)([A-Za-z0-9_$]{1,8})\s*\(/.exec(source);
    if (named) {
      const body = findFunctionBody(source, named[1]);
      if (looksLikeSignatureFunction(body)) candidates.push(body);
    }
    if (!candidates.length) {
      const defRe = /([A-Za-z0-9_$]{2,})\s*=\s*function\s*\(\s*[A-Za-z0-9_$]+\s*\)\s*\{/g;
      let m;
      let guard = 0;
      while ((m = defRe.exec(source)) && guard++ < 400) {
        const open = defRe.lastIndex - 1;
        const end = findBlockEnd(source, open);
        if (end < 0) continue;
        defRe.lastIndex = end;
        const body = source.slice(open + 1, end);
        if (looksLikeSignatureFunction(body)) candidates.push(body);
      }
    }
    for (let c = 0; c < candidates.length; c++) {
      const statements = candidates[c].split(';').map(function (s) { return s.trim(); });
      const ops = [];
      let ok = true;
      for (let i = 0; i < statements.length; i++) {
        const statement = statements[i];
        if (!statement) continue;
        if (/\.split\s*\(/.test(statement)) continue;
        if (/return\b/.test(statement)) continue;
        const op = classifyStatement(source, statement);
        if (!op) {
          ok = false;
          break;
        }
        ops.push(op);
      }
      if (ok && ops.length >= 2) return ops;
    }
    return null;
  }

  function applySignatureOps(value, ops) {
    let chars = String(value).split('');
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (op.op === 'reverse') {
        chars.reverse();
      } else if (op.op === 'splice') {
        chars.splice(0, op.arg || 0);
      } else if (op.op === 'slice') {
        chars = chars.slice(op.arg || 0);
      } else if (op.op === 'swap' && op.pairs) {
        for (let p = 0; p < op.pairs.length; p++) {
          const a = op.pairs[p][0];
          const b = op.pairs[p][1];
          const tmp = chars[a];
          chars[a] = chars[b];
          chars[b] = tmp;
        }
      }
    }
    return chars.join('');
  }

  function resolveJsUrl(response) {
    const assets = response && response.assets;
    if (assets && assets.js) {
      return assets.js.charAt(0) === '/' ? API_BASE + assets.js : assets.js;
    }
    const cfg = readYtcfg('PLAYER_JS_URL');
    if (cfg) return cfg.charAt(0) === '/' ? API_BASE + cfg : cfg;
    const script = document.querySelector('script[src*="/s/player/"]');
    if (script && script.src) return script.src;
    return null;
  }

  function fetchText(url) {
    return new Promise(function (resolve, reject) {
      if (typeof GM_xmlhttpRequest !== 'function') {
        reject(new Error('缺少 GM_xmlhttpRequest'));
        return;
      }
      GM_xmlhttpRequest({
        method: 'GET',
        url: url,
        timeout: 25000,
        onload: function (response) {
          if (response.status >= 200 && response.status < 300 && response.responseText) resolve(response.responseText);
          else reject(new Error('HTTP ' + response.status));
        },
        onerror: function () { reject(new Error('请求失败')); },
        ontimeout: function () { reject(new Error('请求超时')); },
      });
    });
  }

  async function getPlayerJs(url) {
    if (state.jsCache.has(url)) return state.jsCache.get(url);
    const text = await fetchText(url);
    if (state.jsCache.size > 2) state.jsCache.clear();
    state.jsCache.set(url, text);
    return text;
  }

  function applyCipher(cipher, ops) {
    let params;
    try {
      params = new URLSearchParams(cipher);
    } catch (e) {
      return null;
    }
    const url = params.get('url');
    if (!url) return null;
    const s = params.get('s');
    if (!s) return url;
    const sp = params.get('sp') || 'signature';
    let decoded = s;
    try { decoded = decodeURIComponent(s); } catch (e) { /* 保留原值 */ }
    const signature = applySignatureOps(decoded, ops);
    try {
      const target = new URL(url);
      target.searchParams.set(sp, signature);
      return target.href;
    } catch (e) {
      return url + '&' + sp + '=' + encodeURIComponent(signature);
    }
  }

  async function resolveCipherFormats(items, jsUrl) {
    const pending = items.filter(function (item) { return !item.url && item.cipher; });
    if (!pending.length) return items;
    let ops = null;
    if (jsUrl) {
      try {
        const source = await getPlayerJs(jsUrl);
        ops = extractSignatureOps(source);
        log('签名规则', ops);
      } catch (e) {
        warn('读取播放器脚本失败', e);
      }
    }
    if (!ops) return items;
    for (let i = 0; i < pending.length; i++) {
      try {
        pending[i].url = applyCipher(pending[i].cipher, ops);
      } catch (e) {
        pending[i].url = null;
      }
    }
    return items;
  }

  /* ============================================================
   * 格式整理
   * ============================================================ */

  function normalizeFormat(raw, hint) {
    const mime = String(raw.mimeType || '');
    const isAudio = /^audio\//i.test(mime);
    const isVideo = /^video\//i.test(mime);
    if (!isAudio && !isVideo) return null;

    const codecs = parseCodecs(mime);
    let hasAudioTrack = false;
    for (let i = 0; i < codecs.length; i++) {
      if (/^(mp4a|opus|vorbis)/i.test(codecs[i])) hasAudioTrack = true;
    }
    if (!hasAudioTrack && (raw.audioQuality || raw.audioSampleRate)) hasAudioTrack = true;

    let kind;
    if (isAudio) kind = 'audio';
    else if (hasAudioTrack || hint === 'progressive') kind = 'progressive';
    else kind = 'video';

    return {
      itag: Number(raw.itag) || 0,
      url: raw.url || null,
      cipher: raw.signatureCipher || raw.cipher || null,
      mime: mime,
      kind: kind,
      codec: codecLabel(mime),
      container: containerLabel(mime),
      ext: extensionOf(mime, kind === 'audio' ? 'audio' : 'video'),
      height: Number(raw.height) || parseHeight(raw.qualityLabel),
      width: Number(raw.width) || 0,
      fps: Number(raw.fps) || 0,
      bitrate: Number(raw.bitrate) || 0,
      contentLength: Number(raw.contentLength) || 0,
      durationMs: Number(raw.approxDurationMs) || 0,
      qualityLabel: raw.qualityLabel || '',
    };
  }

  function collectFormats(streamingData) {
    const items = [];
    const formats = streamingData.formats || [];
    const adaptive = streamingData.adaptiveFormats || [];
    for (let i = 0; i < formats.length; i++) {
      const item = normalizeFormat(formats[i], 'progressive');
      if (item) items.push(item);
    }
    for (let i = 0; i < adaptive.length; i++) {
      const item = normalizeFormat(adaptive[i], 'adaptive');
      if (item) items.push(item);
    }
    return items;
  }

  function dedupeVideo(list) {
    const byHeight = new Map();
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const key = item.height || item.itag;
      const group = byHeight.get(key) || [];
      group.push(item);
      byHeight.set(key, group);
    }
    const result = [];
    byHeight.forEach(function (group) {
      const avc = group.filter(function (x) { return x.codec === 'H.264'; })
        .sort(function (a, b) { return b.bitrate - a.bitrate; })[0];
      const best = group.slice().sort(function (a, b) { return b.bitrate - a.bitrate; })[0];
      if (avc) result.push(avc);
      if (best && best !== avc) result.push(best);
    });
    result.sort(function (a, b) { return (b.height - a.height) || (b.bitrate - a.bitrate); });
    return result;
  }

  function dedupeAudio(list) {
    const byCodec = new Map();
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const current = byCodec.get(item.codec);
      if (!current || item.bitrate > current.bitrate) byCodec.set(item.codec, item);
    }
    const result = [];
    byCodec.forEach(function (item) { result.push(item); });
    result.sort(function (a, b) {
      if (a.codec === 'AAC' && b.codec !== 'AAC') return -1;
      if (b.codec === 'AAC' && a.codec !== 'AAC') return 1;
      return b.bitrate - a.bitrate;
    });
    return result;
  }

  function groupFormats(items) {
    const progressive = [];
    const videos = [];
    const audios = [];
    const hidden = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item.url) {
        hidden.push(item);
        continue;
      }
      if (item.kind === 'progressive') progressive.push(item);
      else if (item.kind === 'video') videos.push(item);
      else audios.push(item);
    }
    progressive.sort(function (a, b) { return (b.height - a.height) || (b.bitrate - a.bitrate); });
    return {
      progressive: progressive,
      video: dedupeVideo(videos),
      audio: dedupeAudio(audios),
      hidden: hidden,
    };
  }

  /* ============================================================
   * 界面
   * ============================================================ */

  const STYLE = [
    ':host{all:initial;--fg:#0f0f0f;--bg:#fff;--sub:#606060;--line:rgba(0,0,0,.1);--chip:#f2f2f2;',
    '--accent:#065fd4;--accent-fg:#fff;--row-hover:rgba(0,0,0,.05);--warn-bg:#fff4e5;--warn-fg:#8a5300;}',
    ':host(.dark){--fg:#f1f1f1;--bg:#212121;--sub:#aaa;--line:rgba(255,255,255,.16);--chip:#303030;',
    '--accent:#3ea6ff;--accent-fg:#0f0f0f;--row-hover:rgba(255,255,255,.07);--warn-bg:#3a2c00;--warn-fg:#ffcf70;}',
    '*{box-sizing:border-box;}',
    '.fab{position:fixed;right:20px;bottom:96px;display:inline-flex;align-items:center;gap:7px;padding:11px 16px;border:none;',
    'border-radius:22px;background:#272727;color:#fff;font:500 13px/1 Roboto,"Noto Sans SC",system-ui,sans-serif;',
    'cursor:pointer;box-shadow:0 4px 18px rgba(0,0,0,.35);pointer-events:auto;}',
    '.fab:hover{background:#3f3f3f;}',
    '.fab[hidden]{display:none;}',
    '.fab svg{display:block;}',
    '.panel{position:fixed;top:72px;right:20px;width:min(430px,calc(100vw - 32px));max-height:calc(100vh - 140px);',
    'display:flex;flex-direction:column;background:var(--bg);color:var(--fg);border-radius:12px;overflow:hidden;',
    'box-shadow:0 10px 40px rgba(0,0,0,.4);font:13px/1.5 Roboto,"Noto Sans SC",system-ui,sans-serif;pointer-events:auto;}',
    '.panel[hidden]{display:none;}',
    '.head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 14px;border-bottom:1px solid var(--line);}',
    '.htitle{font-size:14px;font-weight:600;}',
    '.head-acts{display:flex;align-items:center;gap:2px;}',
    '.ghost,.close{background:none;border:none;color:var(--sub);font:inherit;cursor:pointer;padding:5px 8px;border-radius:6px;}',
    '.close{font-size:18px;line-height:1;padding:2px 8px 4px;}',
    '.ghost:hover,.close:hover{background:var(--chip);color:var(--fg);}',
    '.body{padding:14px;overflow-y:auto;flex:1 1 auto;}',
    '.meta{display:flex;gap:10px;margin-bottom:12px;align-items:flex-start;}',
    '.thumb{width:104px;height:58px;object-fit:cover;border-radius:6px;background:var(--chip);flex:none;}',
    '.mtxt{min-width:0;display:flex;flex-direction:column;gap:4px;}',
    '.vtitle{font-size:14px;font-weight:600;line-height:1.35;word-break:break-word;}',
    '.msub{font-size:12px;color:var(--sub);}',
    '.note{padding:8px 10px;border-radius:8px;background:var(--chip);color:var(--sub);font-size:12px;line-height:1.65;margin-bottom:12px;}',
    '.note.warn{background:var(--warn-bg);color:var(--warn-fg);}',
    '.group{margin-bottom:14px;}',
    '.ghead{display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-size:12px;font-weight:600;color:var(--sub);margin-bottom:4px;}',
    '.row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 8px;border-radius:8px;}',
    '.row:hover{background:var(--row-hover);}',
    '.rinfo{display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0;}',
    '.badge{font-size:13px;font-weight:600;}',
    '.codec{font-size:11px;color:var(--sub);border:1px solid var(--line);border-radius:4px;padding:0 4px;}',
    '.size{font-size:11px;color:var(--sub);}',
    '.racts{display:flex;gap:4px;flex:none;}',
    '.act{border:1px solid var(--line);background:none;color:var(--fg);font:inherit;font-size:12px;padding:4px 9px;border-radius:13px;cursor:pointer;white-space:nowrap;}',
    '.act:hover{border-color:var(--accent);color:var(--accent);}',
    '.foot{margin-top:6px;padding-top:10px;border-top:1px solid var(--line);font-size:11px;color:var(--sub);line-height:1.75;}',
    '.foot code{font-family:ui-monospace,Consolas,monospace;background:var(--chip);padding:1px 4px;border-radius:4px;word-break:break-all;}',
    '.toast{position:absolute;left:14px;right:14px;bottom:12px;padding:8px 12px;border-radius:8px;background:var(--accent);color:var(--accent-fg);',
    'font-size:12px;opacity:0;transform:translateY(6px);transition:opacity .18s,transform .18s;pointer-events:none;}',
    '.toast.show{opacity:1;transform:none;}',
    '.loading{display:flex;align-items:center;gap:9px;color:var(--sub);padding:16px 0;}',
    '.spin{width:15px;height:15px;border:2px solid var(--line);border-top-color:var(--accent);border-radius:50%;animation:spin .8s linear infinite;flex:none;}',
    '@keyframes spin{to{transform:rotate(360deg);}}',
    '.error{padding:4px 0;}',
    '.error-title{font-size:13px;font-weight:600;margin-bottom:6px;}',
    '.error-text{font-size:12px;color:var(--sub);line-height:1.7;white-space:pre-line;}',
    '.native{display:inline-flex;align-items:center;justify-content:center;margin-left:8px;padding:0 14px;height:36px;border:none;',
    'border-radius:18px;background:var(--yt-spec-badge-chip-background,#f2f2f2);color:var(--yt-spec-text-primary,#0f0f0f);',
    'font:500 14px/1 Roboto,"Noto Sans SC",system-ui,sans-serif;cursor:pointer;}',
    '.native:hover{background:var(--yt-spec-badge-chip-background-hover,rgba(0,0,0,.1));}',
  ].join('');

  function currentThemeIsDark() {
    const root = document.documentElement;
    if (root && root.hasAttribute('dark')) return true;
    if (document.body && document.body.classList && document.body.classList.contains('dark')) return true;
    return false;
  }

  function applyTheme() {
    if (!hostEl) return;
    if (currentThemeIsDark()) hostEl.classList.add('dark');
    else hostEl.classList.remove('dark');
  }

  function ensureHost() {
    if (hostEl && hostEl.isConnected) return;
    hostEl = document.createElement('div');
    hostEl.id = HOST_ID;
    hostEl.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;';
    shadowEl = hostEl.attachShadow({ mode: 'open' });
    shadowEl.innerHTML = '<style>' + STYLE + '</style>' +
      '<button class="fab" hidden title="解析并下载当前视频">' +
        '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M4 20h16"/></svg>' +
        '<span>下载</span>' +
      '</button>' +
      '<div class="panel" hidden>' +
        '<div class="head"><div class="htitle">视频下载</div><div class="head-acts">' +
          '<button class="ghost" data-act="reload">重新解析</button>' +
          '<button class="close" data-act="close" title="关闭">×</button>' +
        '</div></div>' +
        '<div class="body"></div>' +
        '<div class="toast"></div>' +
      '</div>';
    (document.body || document.documentElement).appendChild(hostEl);

    panelEl = shadowEl.querySelector('.panel');
    bodyEl = shadowEl.querySelector('.body');
    toastEl = shadowEl.querySelector('.toast');
    fabEl = shadowEl.querySelector('.fab');
    fabEl.addEventListener('click', function () { openPanel(); });
    shadowEl.addEventListener('click', onShadowClick);
    applyTheme();
  }

  function onShadowClick(event) {
    let node = event.target;
    while (node && node !== shadowEl && node.tagName !== 'BUTTON') node = node.parentNode;
    if (!node || node.tagName !== 'BUTTON') return;
    const act = node.getAttribute('data-act');
    if (act === 'close') { hidePanel(); return; }
    if (act === 'reload') { openPanel(); return; }
    const index = Number(node.getAttribute('data-i'));
    const item = state.formats[index];
    if (!item) return;
    if (act === 'download') downloadItem(item);
    else if (act === 'copy') copyItem(item);
    else if (act === 'open') openDirect(item.url);
  }

  function showToast(message) {
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove('show'); }, TOAST_MS);
  }

  function setBody(html) {
    if (bodyEl) bodyEl.innerHTML = html;
  }

  function loadingHtml(text) {
    return '<div class="loading"><div class="spin"></div><span>' + escapeHtml(text) + '</span></div>';
  }

  function errorHtml(title, text) {
    return '<div class="error"><div class="error-title">' + escapeHtml(title) + '</div>' +
      '<div class="error-text">' + escapeHtml(text) + '</div></div>';
  }

  function hidePanel() {
    if (panelEl) panelEl.hidden = true;
    state.seq++;
  }

  function pickThumbnail(thumbnail) {
    if (!thumbnail || !thumbnail.thumbnails || !thumbnail.thumbnails.length) return '';
    const list = thumbnail.thumbnails.slice().sort(function (a, b) { return (a.width || 0) - (b.width || 0); });
    for (let i = 0; i < list.length; i++) {
      const url = list[i].url || '';
      if (/^https:\/\//i.test(url)) return url;
    }
    return '';
  }

  async function openPanel() {
    ensureHost();
    applyTheme();
    panelEl.hidden = false;
    const seq = ++state.seq;
    const videoIdHint = getVideoIdFromUrl();
    setBody(loadingHtml('正在读取播放器数据…'));

    const response = await loadPlayerResponse(videoIdHint);
    if (seq !== state.seq) return;
    if (!response) {
      setBody(errorHtml('未读取到播放器数据', '请确认视频已经开始播放或刷新页面后重试。受限视频（登录、年龄、会员、地区限制）不会得到支持。'));
      return;
    }

    const status = response.playabilityStatus || {};
    if (status.status && status.status !== 'OK') {
      setBody(errorHtml('该视频无法解析', describePlayability(status)));
      return;
    }

    const streamingData = response.streamingData;
    if (!streamingData || (!streamingData.formats && !streamingData.adaptiveFormats)) {
      setBody(errorHtml('当前会话没有下发直链', 'YouTube 可能对这轮会话使用了服务端自适应（SABR）播放，或内容为直播。请刷新页面后再试。'));
      return;
    }

    setBody(loadingHtml('正在整理可用格式…'));
    let items;
    try {
      items = collectFormats(streamingData);
      items = await resolveCipherFormats(items, resolveJsUrl(response));
    } catch (e) {
      warn('解析格式失败', e);
      setBody(errorHtml('解析失败', String(e && e.message ? e.message : e)));
      return;
    }
    if (seq !== state.seq) return;
    renderPanel(response, items);
  }

  function buildFilename(item) {
    const meta = state.meta || {};
    const parts = [meta.title || 'youtube'];
    if (meta.videoId) parts.push('[' + meta.videoId + ']');
    if (item.kind === 'audio') {
      parts.push('audio');
      const kbps = Math.round((item.bitrate || 0) / 1000);
      if (kbps > 0) parts.push(kbps + 'k');
    } else if (item.height > 0) {
      parts.push(item.height + 'p');
    } else {
      parts.push('itag' + item.itag);
    }
    if (item.codec && item.codec !== '未知编码') parts.push(item.codec);
    return sanitizeFilename(parts.join(' ')) + item.ext;
  }

  function downloadItem(item, options) {
    if (!item || !item.url) {
      showToast('该格式没有可用直链');
      return;
    }
    const silent = !!(options && options.silent);
    const filename = buildFilename(item);
    if (typeof GM_download === 'function') {
      try {
        GM_download({
          url: item.url,
          name: filename,
          headers: { Referer: 'https://www.youtube.com/' },
          onerror: function (details) {
            warn('GM_download 失败', details && details.error);
            openDirect(item.url);
          },
          ontimeout: function () { openDirect(item.url); },
        });
        if (!silent) showToast('已开始下载：' + itemLabel(item) + ' ' + item.codec);
        return;
      } catch (e) {
        warn('GM_download 调用异常', e);
      }
    }
    openDirect(item.url);
    if (!silent) showToast('已在浏览器中打开直链');
  }

  function openDirect(url) {
    if (!url) return;
    try {
      pageWin.open(url, '_blank', 'noopener');
    } catch (e) {
      try { location.href = url; } catch (e2) { /* 忽略 */ }
    }
  }

  function copyItem(item) {
    if (!item || !item.url) return;
    try {
      if (typeof GM_setClipboard === 'function') GM_setClipboard(item.url, 'text');
      else if (pageWin.navigator && pageWin.navigator.clipboard) pageWin.navigator.clipboard.writeText(item.url);
      showToast('直链已复制到剪贴板');
    } catch (e) {
      showToast('复制失败，请改用「打开」按钮');
    }
  }

  function rowHtml(item, index) {
    const size = itemSize(item);
    const sizeText = size > 0 ? formatBytes(size) : '大小未知';
    return '<div class="row">' +
      '<div class="rinfo">' +
        '<span class="badge">' + escapeHtml(itemLabel(item)) + '</span>' +
        '<span class="codec">' + escapeHtml(item.codec) + '</span>' +
        '<span class="codec">' + escapeHtml(item.container) + '</span>' +
        '<span class="size">' + escapeHtml(sizeText) + '</span>' +
      '</div>' +
      '<div class="racts">' +
        '<button class="act" data-act="download" data-i="' + index + '">下载</button>' +
        '<button class="act" data-act="copy" data-i="' + index + '">复制</button>' +
        '<button class="act" data-act="open" data-i="' + index + '">打开</button>' +
      '</div>' +
    '</div>';
  }

  function sectionHtml(title, hint, list) {
    if (!list.length) return '';
    const rows = [];
    for (let i = 0; i < list.length; i++) {
      state.formats.push(list[i]);
      rows.push(rowHtml(list[i], state.formats.length - 1));
    }
    return '<div class="group"><div class="ghead"><span>' + escapeHtml(title) + '</span><span>' +
      escapeHtml(hint || '') + '</span></div>' + rows.join('') + '</div>';
  }

  function renderPanel(response, items) {
    const details = response.videoDetails || {};
    const groups = groupFormats(items);
    const meta = {
      title: details.title || '未命名视频',
      videoId: details.videoId || getVideoIdFromUrl() || '',
    };
    state.meta = meta;
    state.formats = [];
    state.bestAudio = groups.audio.length ? groups.audio[0] : null;

    const parts = [];
    const thumb = pickThumbnail(details.thumbnail);
    const subtitle = [details.author, formatDuration(Number(details.lengthSeconds) || 0)]
      .filter(Boolean).join(' · ');
    parts.push('<div class="meta">' +
      (thumb ? '<img class="thumb" src="' + escapeHtml(thumb) + '" alt="">' : '') +
      '<div class="mtxt"><div class="vtitle">' + escapeHtml(meta.title) + '</div>' +
      '<div class="msub">' + escapeHtml(subtitle) + '</div></div>' +
    '</div>');

    if (groups.hidden.length) {
      parts.push('<div class="note">有 ' + groups.hidden.length +
        ' 个格式需要签名解密，本次未能取得直链，已隐藏。可尝试刷新页面或稍后重新解析。</div>');
    }

    if (groups.progressive.length) {
      parts.push(sectionHtml('完整视频（含音轨）', '可直接使用', groups.progressive));
    } else {
      parts.push('<div class="note warn">本轮会话没有下发「音视频合一」的流。需要声音时请分别下载视频轨与音频轨，再用本页底部的命令合并。</div>');
    }

    if (groups.video.length) {
      parts.push(sectionHtml('视频轨（无声音）', '需与音频轨合并', groups.video));
    }

    if (groups.audio.length) {
      parts.push(sectionHtml('音频轨', state.bestAudio ? '优先选择第一个' : '', groups.audio));
    }

    if (!groups.progressive.length && !groups.video.length && !groups.audio.length) {
      parts.push('<div class="note">没有可用的可下载格式。</div>');
    }

    parts.push('<div class="foot">直链由当前浏览器会话生成，通常数小时内有效，过期后重新点击「重新解析」即可。<br>' +
      '把视频轨与音频轨放进同一目录后，可用 ffmpeg 合并：<br>' +
      '<code>ffmpeg -i video.mp4 -i audio.m4a -c copy out.mp4</code></div>');

    setBody(parts.join(''));
  }

  /* ============================================================
   * 入口按钮（播放器控制栏 / 标题操作区 / 悬浮按钮）
   * ============================================================ */

  function buildDownloadIcon() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '24');
    svg.setAttribute('height', '24');
    svg.setAttribute('focusable', 'false');
    svg.style.width = '100%';
    svg.style.height = '100%';
    svg.style.pointerEvents = 'none';
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('d', 'M17 18v1H6v-1h11zm-.5-6.6-.7-.7-3.8 3.7V4h-1v10.4l-3.8-3.8-.7.7 5 5 5-4.9z');
    svg.appendChild(path);
    return svg;
  }

  function removeNativeEntry() {
    if (nativeEntry && nativeEntry.parentNode) nativeEntry.parentNode.removeChild(nativeEntry);
    nativeEntry = null;
    const stale = document.getElementById(NATIVE_ENTRY_ID);
    if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
  }

  function injectPlayerButton() {
    if (nativeEntry && nativeEntry.isConnected) return true;
    if (!isVideoPage()) { removeNativeEntry(); return false; }
    const container = document.querySelector('#movie_player .ytp-chrome-controls .ytp-right-controls');
    if (!container) return false;
    const button = document.createElement('button');
    button.id = NATIVE_ENTRY_ID;
    button.className = 'ytp-button';
    button.title = '解析并下载当前视频';
    button.style.height = '100%';
    button.appendChild(buildDownloadIcon());
    button.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      openPanel();
    });
    container.insertBefore(button, container.firstChild);
    nativeEntry = button;
    log('已在播放器控制栏插入下载按钮');
    return true;
  }

  function injectTitleButton() {
    if (nativeEntry && nativeEntry.isConnected) return true;
    if (!isVideoPage()) return false;
    const container = document.querySelector('#top-level-buttons-computed') ||
      document.querySelector('ytd-watch-metadata #top-level-buttons-computed') ||
      document.querySelector('ytd-menu-renderer #top-level-buttons-computed');
    if (!container) return false;
    const button = document.createElement('button');
    button.id = NATIVE_ENTRY_ID;
    button.className = 'native';
    button.type = 'button';
    button.title = '解析并下载当前视频';
    button.textContent = '下载';
    button.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      openPanel();
    });
    container.appendChild(button);
    nativeEntry = button;
    log('已在标题操作区插入下载按钮');
    return true;
  }

  function updateEntry() {
    ensureHost();
    applyTheme();
    if (!settings.showEntry || !isVideoPage()) {
      if (fabEl) fabEl.hidden = true;
      removeNativeEntry();
      return;
    }
    let hasNative = false;
    if (settings.entry === 'auto') {
      hasNative = injectPlayerButton() || injectTitleButton();
    } else {
      removeNativeEntry();
    }
    if (fabEl) {
      const isShorts = location.pathname.indexOf('/shorts') === 0;
      fabEl.hidden = hasNative;
      fabEl.style.left = isShorts ? '20px' : '';
      fabEl.style.right = isShorts ? 'auto' : '';
    }
  }

  /* ============================================================
   * 启动、导航与菜单
   * ============================================================ */

  function onNavigate() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    removeNativeEntry();
    hidePanel();
    updateEntry();
  }

  function hookNavigation() {
    const events = ['yt-navigate', 'yt-navigate-finish', 'yt-page-data-updated'];
    for (let i = 0; i < events.length; i++) {
      document.addEventListener(events[i], function () {
        setTimeout(onNavigate, 60);
      });
    }
    window.addEventListener('popstate', function () { setTimeout(onNavigate, 60); });
    setInterval(onNavigate, 800);
    setInterval(updateEntry, ENTRY_POLL_MS);
  }

  let menuIds = [];

  function refreshMenu() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    if (typeof GM_unregisterMenuCommand === 'function') {
      for (let i = 0; i < menuIds.length; i++) {
        try { GM_unregisterMenuCommand(menuIds[i]); } catch (e) { /* 忽略 */ }
      }
    }
    menuIds = [];
    const register = function (label, handler) {
      try {
        const id = GM_registerMenuCommand(label, handler);
        if (id) menuIds.push(id);
      } catch (e) { /* 忽略 */ }
    };
    register('打开下载面板', function () { openPanel(); });
    register('入口样式：' + (settings.entry === 'fab' ? '悬浮按钮' : '播放器按钮（优先）'), function () {
      settings.entry = settings.entry === 'fab' ? 'auto' : 'fab';
      saveSettings();
      removeNativeEntry();
      updateEntry();
      refreshMenu();
    });
    register('显示入口：' + (settings.showEntry ? '开' : '关'), function () {
      settings.showEntry = !settings.showEntry;
      saveSettings();
      removeNativeEntry();
      updateEntry();
      refreshMenu();
    });
    register('调试日志：' + (settings.debug ? '开' : '关'), function () {
      settings.debug = !settings.debug;
      saveSettings();
      refreshMenu();
      log('调试日志已开启');
    });
  }

  function start() {
    ensureHost();
    refreshMenu();
    updateEntry();
    hookNavigation();

    try {
      const observer = new MutationObserver(function () { applyTheme(); });
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['dark'] });
    } catch (e) { /* 忽略 */ }

    log('脚本已启动', location.href);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();