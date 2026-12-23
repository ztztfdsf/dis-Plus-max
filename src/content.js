/* ══════════════════════════════════════════════════════════════════
 * MoeGuard 喵图混淆 —— 隔离世界 UI (ISOLATED world, document_idle) v1.5
 *
 * 职责:
 *   1. 读配置 → 同步给主世界 hook
 *   2. 聊天流里自动检测喵图 → 解码 → 换成原图显示 + 「已解码 ✓」角标
 *   3. 输入框预览「已混淆 (发送后加密)」角标
 *   4. 右键「解码此图片」弹窗
 *   5. 遥测转发给后台 (弹窗调试面板)
 *
 * 2026 Discord DOM 事实:
 *   - 消息列表: [data-list-id="chat-messages"] 下的 <li>, 没有 <article>
 *   - 图片显示走 media.discordapp.net (webp 重编码 + ?width=&height=),
 *     必须换成 cdn.discordapp.com 原始 URL 才能无损解码
 * ══════════════════════════════════════════════════════════════════ */
'use strict';
(function () {
  /* 【诊断印记】写到一个独立隐藏 div 的 data-* 上
   * 历史教训: Discord 用 react-helmet 接管 <html>/<head> 属性, 会抹掉外来 data-*;
   *   window.localStorage 也被 Discord 删掉了(防盗 token) → 主世界读不到。
   *   自己新建的 div 在 React 根之外, 不会被调和掉。 */
  /* 【版本号】优先读 manifest —— 不能再靠手改字面量
   * 这个项目里已经有三处版本号各自写死过 (popup.html、background.js、这里),
   * 结果三处全停在 3.6.3 而 manifest 已到 3.6.8 —— 实页排障时
   * 「到底跑的是哪个版本」全靠它, 报错了就是在领错路。
   * 本地仿真页 (无扩展环境) 拿不到 manifest → 回落字面量。 */
  const DIAG_VER = (function () {
    try { return chrome.runtime.getManifest().version; } catch (e) { return '3.6.8'; }
  })();
  let diagEl = null;
  function stamp(k, v) {
    try {
      if (!diagEl || !diagEl.isConnected) {
        diagEl = document.getElementById('__moe_diag');
        if (!diagEl) {
          diagEl = document.createElement('div');
          diagEl.id = '__moe_diag';
          diagEl.style.display = 'none';
          (document.body || document.documentElement).appendChild(diagEl);
        }
      }
      diagEl.setAttribute('data-ver', DIAG_VER);
      diagEl.setAttribute('data-' + k, String(v).slice(0, 200));
    } catch (e) {}
  }

  const Core = window.__MoeGuardCore;
  const FMT = window._moeFormat;
  if (!Core || !FMT) { stamp('fatal', 'no-core-or-fmt'); return; }

  const EXT = (() => { try { return !!(chrome && chrome.runtime && chrome.runtime.id); } catch (e) { return false; } })();
  const DEFAULTS = { enabled: true, autoDecode: true, previewDecode: true, previewDenoise: true, losslessExact: true, badge: true, tile: 0, salt: '', maxDim: 0, skipAnimated: true, nsfwOnly: true, nsfwThreshold: 0.7, reviewMode: 'local', apiProvider: 'generic', apiUrl: '', apiUser: '', apiKey: '' };
  const cfg = Object.assign({}, DEFAULTS);

  /* ---------- 诊断印记 ---------- */
  stamp('world', EXT ? 'ext' : 'page');
  window.addEventListener('error', (e) => {
    if (e && e.filename && e.filename.indexOf('content.js') >= 0) stamp('err', (e.message || '') + '@' + e.lineno);
  });

  /* ---------- 存储 ---------- */
  function storageGet() {
    return new Promise((res) => {
      if (EXT) {
        try { chrome.storage.sync.get(DEFAULTS, (v) => res(Object.assign({}, DEFAULTS, v))); }
        catch (e) { res(Object.assign({}, DEFAULTS)); }
      } else {
        try { res(Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('moeguard.cfg') || '{}'))); }
        catch (e) { res(Object.assign({}, DEFAULTS)); }
      }
    });
  }

  /* ---------- base64 / blob ---------- */
  function bytesFromBase64(b64) {
    const bin = atob(b64);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }
  function blobToDataUrl(blob) {
    return new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob); });
  }

  /* Firefox content 直抓签名附件，无需等待事件页，也不来回转 base64。
   * 其他扩展优先后台 (页面 CSP 可能阻断)，超过 1.2s 才发一笔直抓兜底。 */
  /* 【空闲超时, 不是总时长】实测: 同一张 3.95MB 的喵图走代理 46KB/s → 要 86 秒;
   * 而 4.92MB 的另一张 202KB/s → 24 秒。旧版用「总时长 12 秒」硬砍, 这两张永远下不完,
   * 表现就是「小图秒解、大图死活不解」。现在改成: 只要还在收字节就一直等,
   * 连续 IDLE_MS 收不到一个字节才算真卡死。 */
  const IDLE_MS = 15000;
  async function fetchDirect(url, range, signal) {
    try {
      const opt = { credentials: 'omit', cache: 'no-store', signal };
      if (range) opt.headers = { Range: 'bytes=' + range };
      const r = await fetch(url, opt);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const mimeHdr = r.headers.get('content-type') || 'image/png';
      const lenHdr = Number(r.headers.get('content-length') || 0);
      const reader = (r.body && typeof r.body.getReader === 'function') ? r.body.getReader() : null;
      let raw;
      if (reader) {
        const parts = [];
        let total = 0;
        for (;;) {
          const got = await Promise.race([
            reader.read(),
            new Promise((res) => setTimeout(() => res({ __idle: true }), IDLE_MS)),
          ]);
          if (got && got.__idle) {
            try { reader.cancel(); } catch (e) {}
            throw new Error('idle:' + IDLE_MS + 'ms recv=' + total + '/' + (lenHdr || '?'));
          }
          if (got.done) break;
          parts.push(got.value);
          total += got.value.length;
        }
        raw = new Uint8Array(total);
        let o = 0;
        for (const p2 of parts) { raw.set(p2, o); o += p2.length; }
      } else {
        raw = new Uint8Array(await r.arrayBuffer());
      }
      let bytes = raw;
      if (FMT.crossRealm) { bytes = new Uint8Array(raw.length); bytes.set(raw); }
      return { ok: true, bytes, mime: mimeHdr };
    } catch (e) { return { ok: false, error: String(e) }; }
  }
  function fetchImg(url, range, opts) {
    return new Promise((resolve) => {
      /* 外部可以传入 AbortController: 预筛判定"不是喵图"时, 顺带把正在跑的整图请求掐掉 */
      const extCtl = opts && opts.ctl;
      const ctl = extCtl || new AbortController();
      let done = false, direct = false, bg = false, directErr = '', bgErr = '', hedge;
      /* 【按用途分开的预算】预筛只要 128 字节 → 10 秒足够;
       * 整图可能几 MB、代理下几十秒 → 给足, 真正的卡死由 fetchDirect 的空闲超时兜底。 */
      const budget = range ? 10000 : 300000;
      const timer = setTimeout(() => finish({ ok: false, error: 'timeout:' + (budget / 1000) + 's' }), budget);
      function finish(r) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(hedge);
        if (!extCtl) ctl.abort();
        resolve(r);
      }
      function failed() {
        if (directErr && (!EXT || bgErr)) finish({ ok: false, error: [directErr, bgErr].filter(Boolean).join(' | ').slice(0, 160) });
      }
      function startDirect() {
        if (done || direct) return;
        direct = true;
        fetchDirect(url, range, ctl.signal).then((r) => {
          if (done) return;
          if (r.ok) return finish(r);
          directErr = 'direct:' + r.error;
          if (EXT) startBg();
          failed();
        });
      }
      function startBg() {
        if (done || bg) return;
        bg = true;
        function bgFailed(reason) { bgErr = 'bg:' + reason; startDirect(); failed(); }
        try {
          chrome.runtime.sendMessage({ action: 'fetchImg', url, range, omit: !!(opts && opts.omit) }, (r) => {
            const le = chrome.runtime.lastError;
            if (done) return;
            if (r && r.ok && r.base64) {
              try { return finish({ ok: true, bytes: bytesFromBase64(r.base64), mime: r.mime }); }
              catch (e) { return bgFailed(String(e)); }
            }
            bgFailed((r && r.error) || (le && le.message) || 'no-reply');
          });
        } catch (e) { bgFailed(String(e)); }
      }
      if (!EXT || FMT.crossRealm) startDirect();
      /* 后台页兜底 1200ms → 600ms: 火狐 MV3 后台睡死后这条兜底是常态路径,
       * 每张图白等 1.2s 就是「有时慢一拍」的来源。 */
      else { hedge = setTimeout(startDirect, 600); startBg(); }
    });
  }
  function tele(data) { if (EXT) { try { chrome.runtime.sendMessage({ action: 'moe-telemetry', data }); } catch (e) {} } }

  /* ---------- URL 规整: 嵌入图代理 / media 代理 → cdn 原始 ---------- */
  /* Discord 把链接抓成嵌入图后，图片地址是
   *   images-ext-N.discordapp.net/external/<签名>/https/cdn.discordapp.com/attachments/...
   * 也有 Discord 把 ':' '/' '?' '&' 百分号编码的写法。先还原出目标附件地址。 */
  function canonicalEmbedded(u) {
    let s = String(u || '').trim();
    for (let depth = 0; depth < 4; depth++) {
      let url;
      try { url = new URL(s, location.href); } catch (e) { break; }
      if (!/^images-ext-\d+\.discordapp\.net$/i.test(url.hostname)) break;
      const m = url.pathname.match(/^\/external\/[^/]+\/(.+)$/i);
      if (!m) break;
      let rest = m[1], decoded;
      try { decoded = decodeURIComponent(rest); } catch (e) { decoded = rest; }
      /* Discord 有时把代理的查询串编码成 /external/<签名>/%3Fsize%3D44/https/... 的一段 */
      const sm = decoded.match(/^(?:\?([^/]*))?\/?(https?)(?::\/+|\/+)(.*)$/i);
      if (!sm || !sm[3]) break;
      const tail = sm[3];
      const qi = tail.indexOf('?');
      const pathPart = qi < 0 ? tail : tail.slice(0, qi);
      const qparts = [sm[1] || '', qi < 0 ? '' : tail.slice(qi + 1), url.search ? url.search.slice(1) : ''];
      const seen = new Set(), qs = [];
      for (const part of qparts) for (const item of (part || '').split('&')) { if (item && !seen.has(item)) { seen.add(item); qs.push(item); } }
      const next = sm[2].toLowerCase() + '://' + pathPart + (qs.length ? '?' + qs.join('&') : '');
      if (!next || next === s) break;
      s = next;
    }
    return s;
  }
  function isExternalProxy(u) {
    try {
      const raw = new URL(u, location.href);
      return /^images-ext-\d+\.discordapp\.net$/i.test(raw.hostname) && isExternalTarget(u);
    } catch (e) { return false; }
  }
  /* 外站嵌入图必须走 Discord 自己的 images-ext 代理取：去掉 width/height 等缩放参数，
   * 代理会返回目标外站的【原始 PNG】（实测 24,424,980 字节 / 3608×5144）。
   * 直连 sparktocomfy.com 在 Firefox 会被页面 CSP 与扩展 host 权限双拦 (NetworkError)。 */
  function embeddedProxyOriginal(u) {
    try {
      const raw = new URL(u, location.href);
      if (!/^images-ext-\d+\.discordapp\.net$/i.test(raw.hostname)) return '';
      if (!isExternalTarget(u)) return '';
      raw.search = '';
      return raw.href;
    } catch (e) { return ''; }
  }
  function toOriginalUrl(u) {
    try {
      const p = embeddedProxyOriginal(u);
      if (p) return p;
      const url = new URL(canonicalEmbedded(u), location.href);
      if (/^media(-b\d)?\.discordapp\.net$/.test(url.hostname) && url.pathname.startsWith('/attachments/')) {
        url.hostname = 'cdn.discordapp.com';
      }
      if (url.hostname === 'cdn.discordapp.com') {
        for (const k of ['width', 'height', 'format', 'quality', 'animated', 'size']) url.searchParams.delete(k);
      }
      return url.href;
    } catch (e) { return u || ''; }
  }
  function isAttachment(u) {
    try {
      const raw = new URL(u, location.href);
      const url = new URL(canonicalEmbedded(u), location.href);
      if (/(^|\.)discordapp\.(com|net)$/.test(url.hostname)) return /^\/attachments\//.test(url.pathname);
      /* 外站链接被 Discord 抓成嵌入图后走 images-ext-N.discordapp.net/external/<签名>/<目标地址>；
         目标地址不在 Discord 域名下（如 sparktocomfy.com），以前只认 /attachments/ 会整类跳过。 */
      return /^images-ext-\d+\.discordapp\.net$/i.test(raw.hostname);
    } catch (e) { return false; }
  }
  function isExternalTarget(u) {
    try { return !/(^|\.)discordapp\.(com|net)$/i.test(new URL(canonicalEmbedded(u), location.href).hostname); }
    catch (e) { return false; }
  }

  /* ---------- 从 img 反查附件原始地址 (2026+ Discord 新 DOM) ----------
   * 2026 起 Discord 把消息图渲染成 blob:https://discord.com/… (lazyImg 组件
   * 自己 fetch 媒体代理的 webp 再转 objectURL), img.src 里再也看不到附件地址,
   * isAttachment(blob:) 永不命中 → 整条解码管线一张都不接 (实测 diag new=0)。
   * 原始附件地址只存在于同容器的 originalLink 锚点:
   *   href          = cdn.discordapp.com 原图 (带 ex/is/hm 签名, 首选)
   *   data-safe-src = 媒体代理重编码 URL (兜底, toOriginalUrl 会回源)
   * 【防串图】只认「恰好 1 个附件锚点、且 img ≤ 2 个(真图+占位)」的那一层,
   *   否则多图 mosaic 里爬高层会命中别的图的锚点 → 解码结果串图。 */
  function origUrlFor(img) {
    try {
      let el = img;
      for (let i = 0; i < 5 && el; i++, el = el.parentElement) {
        if (!el.querySelectorAll) continue;
        const as = el.querySelectorAll('a[href*="discordapp.com/attachments/"], a[href*="images-ext"], a[href*="discordapp.com%2Fattachments"], a[data-safe-src*="discordapp.com/attachments/"], a[data-safe-src*="images-ext"]');
        if (!as.length) continue;
        if (as.length !== 1 || el.querySelectorAll('img').length > 2) return '';
        const a = as[0];
        const h = a.getAttribute('href') || '';
        if (isAttachment(h)) return toOriginalUrl(h);
        const ss = a.getAttribute('data-safe-src') || '';
        if (ss && isAttachment(ss)) return toOriginalUrl(ss);
        return '';
      }
    } catch (e) {}
    return '';
  }

  /* ---------- 共用字体 (跟 Discord 主题变量) ---------- */
  const FONT = 'var(--font-primary),"Segoe UI","Microsoft YaHei",sans-serif';

  /* ---------- Toast (Discord 原生悬浮面色调) ---------- */
  let toastEl = null;
  function toast(msg, ms) {
    try {
      if (!toastEl) {
        toastEl = document.createElement('div');
        toastEl.style.cssText = 'position:fixed;bottom:78px;left:50%;transform:translateX(-50%);z-index:2147483646;' +
          'background:var(--background-surface-highest,#fff);color:var(--text-default,#2e3338);' +
          'font:600 13px/1.4 ' + FONT + ';padding:8px 14px;border-radius:var(--radius-sm,8px);' +
          'box-shadow:var(--shadow-border),var(--shadow-medium);max-width:72vw;' +
          'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
        document.body.appendChild(toastEl);
      }
      toastEl.textContent = msg;
      toastEl.style.display = 'block';
      clearTimeout(toastEl._t);
      toastEl._t = setTimeout(() => { if (toastEl) toastEl.style.display = 'none'; }, ms || 2600);
    } catch (e) {}
  }

  /* ---------- 预筛: 只取前 128 字节读 moEg 标记块 ----------
   * 混淆产物会在 PNG 的 IHDR 后插入 'moEg' ancillary 块,
   * 因此只需 128 字节就能安全判定「是不是喵图」,
   * 普通图片/表情/头像永不会被完整下载或解码 → 不影响正常交流。
   * 尺寸整除作为辅助兜底 (兼容旧版无标记块的图)。
   * -------------------------------------------------- */
  const prefilterCache = new Map(); // attachKey → Promise<'moe'|'legacy'|'no'|'retry'>
  const markerCache = new Map();    // attachKey → {w,h,B,saltOk}  给缩略图预览用
  const fullBytes = new Map();      // url → {bytes, mime}: 预筛时顺手拿到的完整字节, 解码时复用
  let prefilterErr = '';            // 最近一次预筛失败的真实原因 (进诊断面板, 不能再吞)
  function prefilter(url) {
    const pkey = attachKey(url);
    if (prefilterCache.has(pkey)) return prefilterCache.get(pkey);
    const p = (async () => {
      /* 外站嵌入图 (sparktocomfy 等) 的服务器不认带 Range 的 CORS 预检，
       * Range 请求会直接 405 失败；只能整份 GET（有 Access-Control-Allow-Origin: *）。 */
      const ext = isExternalTarget(url);
      /* images-ext 代理（host 在权限内、CSP 放行）支持 Range，可以只要 128 字节；
       * 只有直连外站目标（没有代理时）才必须整份 GET。 */
      const noRange = ext && !isExternalProxy(url);
      const fr = await fetchImg(url, noRange ? null : '0-127', noRange ? { omit: true } : undefined);
      if (!fr.ok || !fr.bytes.length) {      // 抓不到字节 ≠ 不是喵图
        prefilterErr = (fr && fr.error) || 'no-bytes';
        stamp('pre', prefilterErr);
        return 'retry';
      }
      const b = fr.bytes;
      /* 【省一趟网络】CDN 忽略 Range 时会把整个文件回给我们 (GCS 有时不走 206),
       * 这些字节就是完整原图 —— 留着给解码直接用, 不再重复下载一整张。 */
      const maxStore = ext ? 48 * 1024 * 1024 : 12 * 1024 * 1024;
      if (b.length > 128 && b.length <= maxStore && fullBytes.size < (ext ? 8 : 32)) fullBytes.set(attachKey(url), { bytes: b, mime: fr.mime });
      if (!Core.isPng(b)) return 'no';
      const mk = Core.pngReadMarker(b, cfg.salt);
      /* 顺手留下 marker: 缩略图预览解码要用它里面的 w/h (种子和 tile 网格全靠这两个数) */
      if (mk) { try { markerCache.set(pkey, mk); } catch (e) {} }
      if (mk) return mk.saltOk ? 'moe' : 'bad-salt';
      if (b.length >= 24) {
        const w = (b[16] << 24 | b[17] << 16 | b[18] << 8 | b[19]) >>> 0;
        const h = (b[20] << 24 | b[21] << 16 | b[22] << 8 | b[23]) >>> 0;
        // 喵图尺寸 = tile 网格 + 两边定位框; tile 是 2 幂 (64/128/256/…)
        const F2 = 2 * (Core.V3_FRAME || 12);
        if (w > F2 && h > F2) {
          const gw = w - F2, gh = h - F2;
          for (let T = 64; T <= (Core.V3_CAP_TILE || 1024); T *= 2) {
            if (gw % T === 0 && gh % T === 0) return 'legacy';
          }
        }
      }
      return 'no';
    })().catch((e) => {
      prefilterErr = 'throw:' + String((e && e.message) || e).slice(0, 80);
      stamp('pre', prefilterErr);
      return 'retry';
    });
    prefilterCache.set(pkey, p);
    p.then((v) => { if (v === 'retry') prefilterCache.delete(pkey); }).catch(() => prefilterCache.delete(pkey));
    return p;
  }

  /* ---------- 解码管线 (带缓存) ----------
   * 缓存策略: 稳定结果(decoded/not-moe/bad-salt/resized) 永久缓存;
   *   瞬时失败(fetch-fail) 不缓存 → 下一轮能重试
   *   (历史问题: MV3 的 SW 被杀/网络抖动导致一次失败, 就永远不再试 → 看着像「不自动」) */
  const cache = new Map(); // origUrl → Promise<{status, blob?, width?, height?}>
  /* 已解码结果的【同步】索引: origUrl → {url(objectURL), w, h, meta}
   * 为何要单独开一份: cache 里是 Promise, 取值得 await → 一个微任务后才能换 src,
   *   而大图弹窗那一帧已经把混淆图画出来了 (主人看到的“先闪一下混淆图”)。
   *   有了同步索引就能在节点插入的同一个任务里直接置换。 */
  /* 【统一索引】附件路径 → 屏幕上那份还原图 (objectURL / 尺寸 / 是否逐像素精确)。
   * 为何要同步索引: 大图弹窗那一帧已经把混淆图画出来了, 只有同步表能同任务内换掉它。 */
  const shownSync = new Map();
  /** 附件身份键: 只用 pathname (/attachments/<频道>/<附件id>/<文件名>)
   *  为何不用完整 URL: Discord 的签名参数 ex/is/hm 会定期刷新,
   *  列表缩图与大图拿到的签名可能不同 → 完整 URL 做键会认不出是同一张。 */
  function attachKey(u) {
    try {
      const url = new URL(canonicalEmbedded(u), location.href);
      return /(^|\.)discordapp\.(com|net)$/i.test(url.hostname) ? url.pathname : url.hostname + url.pathname;
    } catch (e) { return String(u || ''); }
  }
  function decodeUrl(origUrl, skipPrefilter, force) {
    /* 【键 = 附件身份, 不是签名 URL】ex/is/hm 会刷新, 拿完整 URL 当键等于每次都当新图:
     * 滚回去、开大图、签名续签都会重复下载同一张 (这是"抓图慢"的隐藏来源之一)。 */
    const key = attachKey(origUrl);
    if (!force && cache.has(key)) return cache.get(key);
    const p = (async () => {
      /* 【两笔请求并行】预筛(128B)与整图以前是串行: 先等一个 RTT 拿头, 再花几百 KB 下载。
       * 现在同时发: 预筛说"不是喵图"就把整图请求掐掉 (只浪费一小段), 说是就等那份下载。
       * 喵图是常态路径 → 省掉一整个来回; 预筛本身失败也不再直接影响解码。 */
      const ctl = new AbortController();
      /* 【先预筛再决定要不要整图】旧版在 await pre 之前就 fetchExactBytes(整图无损 webp),
       * 预筛说「不是喵图」时 abort 只断得掉直连 (后台/油猴不可中断) → 每张普通图白下整份。
       * 现在必须先拿到预筛结论: no / bad-salt 直接返回, 一字节整图都不发。 */
      const pre = skipPrefilter ? 'moe' : await prefilter(origUrl).catch(() => 'retry');
      if (pre === 'no') return { status: 'not-moe' };
      if (pre === 'bad-salt') return { status: 'bad-salt' };
      if (pre === 'retry') return { status: 'fetch-fail', error: 'prefilter:' + (prefilterErr || '?') };
      let fr = fullBytes.get(key);
      if (fr) fullBytes.delete(key);              // 用完即弃, 不长期占内存
      else {
        fr = await fetchExactBytes(origUrl, ctl);
        if (!fr || !fr.ok) return { status: 'fetch-fail', error: (fr && fr.error) || 'fetch' };
      }
      // 元数据 (ComfyUI workflow 等) 在 moMt chunk 里, 从原始字节提取 → 解码后写回还原图
      let metaChunks = null;
      try { metaChunks = Core.pngReadMetaChunks ? Core.pngReadMetaChunks(fr.bytes) : null; } catch (e) {}
      const img = await FMT.blobToImageData(new Blob([fr.bytes], { type: fr.mime || 'image/png' }));
      const dec = Core.decodeImage(img, { salt: cfg.salt });
      if (!dec.ok) return { status: dec.reason };
      const blob = await FMT.decodedToBlob(dec, metaChunks || []);
      return { status: 'decoded', blob, width: dec.width, height: dec.height, layout: dec.layout, hasMeta: !!(metaChunks && metaChunks.length) };
    })();
    cache.set(key, p);
    // 瞬时失败不落缓存 (含预筛阶段的失败) → 下轮可重试
    p.then((r) => {
      if (!r || r.status === 'fetch-fail' || r.status === 'error') {
        cache.delete(key);
        prefilterCache.delete(attachKey(origUrl));
      }
    }).catch(() => { cache.delete(key); prefilterCache.delete(attachKey(origUrl)); });
    return p;
  }

  /** 把容器改成还原图的真实比例 ----------
   * Discord 把外层容器的 inline aspect-ratio 按【上传的混淆图】算好了,
   * 而混淆图有定位框+补边 → 比例与原图不同。
   * img 自带 min-width/min-height:100% 会把自己撑出容器,
   * 而父层 imageWrapper 是 overflow:hidden → 还原图底部被裁。
   * 修法: 把那个带 aspect-ratio 的容器改成还原图比例 + 松掉 img 的最小尺寸约束。 */
  function fitDecoded(img, w, h) {
    if (!(w > 0 && h > 0)) return;
    try {
      // 大图弹窗 (carouselModal) 走单独一套: 那里靠 img 自身尺寸布局,
      // 改成 100% 会把图拉成弹窗大小。
      if (img.closest('[class*="carouselModal"], [class*="imageDetails"]')) { fitModal(img, w, h); return; }
      img.style.objectFit = 'contain';
      img.style.minWidth = '0';
      img.style.minHeight = '0';
      img.style.maxWidth = '100%';
      img.style.maxHeight = '100%';
      img.style.width = '100%';
      img.style.height = '100%';
      img.removeAttribute('width');
      img.removeAttribute('height');
      const ar = w + ' / ' + h;
      let e = img.parentElement;
      for (let i = 0; i < 6 && e; i++) {
        if (/aspect-ratio/.test(e.getAttribute('style') || '')) { e.style.aspectRatio = ar; break; }
        e = e.parentElement;
      }
    } catch (e) {}
  }

  /** 大图弹窗里的比例修正
   * Discord 按【混淆图】的尺寸给 img 写好了 width/height (如 556×828),
   * 而还原图比例略有不同 (补边+定位框) → 直接换 src 会被拉伸。
   * 做法: 只【缩小】其中一边到真实比例 —— 无失真、不超出原有空间、也不留黑边。 */
  function fitModal(img, w, h) {
    try {
      /* 用 offsetWidth/Height 而不是 getBoundingClientRect:
       * 弹窗带入场动画 (transform: scale), rect 会把缩放算进去 → 算出的
       * 像素值写回 inline 就会越写越小。offsetWidth 是布局尺寸, 不受 transform 影响。 */
      const bw = img.offsetWidth, bh = img.offsetHeight;
      if (!(bw > 1 && bh > 1)) return;
      const want = w / h, got = bw / bh;
      if (Math.abs(want - got) < 0.004) return;
      if (got > want) img.style.width = Math.round(bh * want) + 'px';
      else img.style.height = Math.round(bw / want) + 'px';
      img.style.objectFit = 'contain';
    } catch (e) {}
  }

  /* ---------- 聊天流扫描 (2026 DOM: li 列表) ----------
   * 必须包含 carouselModal: 点开大图时 Discord 把图渲染到 body 下的
   *   layer_xxx > carouselModal 里, 不在 main 内 → 不加就只能看到混淆图。 */
  const MSG_IMG_SEL = '[data-list-id="chat-messages"] img[src], main img[src], [class*="carouselModal"] img[src], [class*="imageDetails"] img[src]';
  const DEV_ANY_IMAGE = !EXT && !!window.__moeDevAnyImage; // 仅本地仿真页使用

  /* ---------- 长图/大图清晰化 ----------
   * Discord 的媒体代理会把图降到请求尺寸 (URL 里的 ?width=&height=&format=webp),
   * 越长的图降得越狠 —— 一张 1024×6000 的长条图被塑到屏幕高,
   * 细字与发丝直接洗成糊块。
   * 做法: 【只在点开大图时】把 src 换成去掉降采样参数的 CDN 原图。
   *   为何不在聊天列表里升: 列表里图本来就只显示 350px 高, 拉原图纯浪费流量。
   *   已解码的喵图本身就是原尺寸 blob, 不需要升。
   * 预加载完再换, 避免中间闪空白。 */
  function upgradeFullRes(img) {
    try {
      if (!img || img.dataset.moeFullRes) return false;
      const s = img.currentSrc || img.src || '';
      if (!s) return false;
      let full = '';
      if (/^(blob:|data:)/.test(s)) {
        if (img.dataset.moeScan === 'decoded') return false;    // 还原图本身就是全尺寸, 不能再换成混淆原图
        // 2026+ blob: 渲染 —— blob 是媒体代理的降采样 webp, 原图在锚点 href 上
        full = origUrlFor(img);
        if (!full) return false;
      } else {
        if (!isAttachment(s)) return false;
        let hasDownscale = false;
        try {
          const u = new URL(s, location.href);
          hasDownscale = ['width', 'height', 'format', 'quality', 'size'].some((k) => u.searchParams.has(k));
        } catch (e) { return false; }
        if (!hasDownscale) return false;                        // 本来就是原图
        full = toOriginalUrl(s);
        if (!full || full === s) return false;
      }
      img.dataset.moeFullRes = 'loading';
      const pre = new Image();
      pre.decoding = 'async';
      pre.onload = () => {
        try {
          img.dataset.moeFullRes = '1';
          img.dataset.moeScan = 'not-moe';                     // 告知扫描器: 这张不用再预筛
          img.dataset.moeScanSrc = full;
          img.removeAttribute('srcset');
          img.src = full;
          stamp('fullres', pre.naturalWidth + 'x' + pre.naturalHeight);
        } catch (e) {}
      };
      pre.onerror = () => { img.dataset.moeFullRes = 'fail'; };
      pre.src = full;
      return true;
    } catch (e) { return false; }
  }


  /** 【统一上屏】一张还原图落到 img 上 (列表 / 大图共用一条路)
   *  rec.precise=false → 视觉无损的快还原 (原尺寸 avif)
   *  rec.precise=true  → 逐像素精确版 (只在下载时才会产出)
   *  两者界面上都是「已解析」—— 主人 2026-12 的口径: 视觉无损就够,
   *  完整无损只在【下载】时才拉。 */
  function tierRank(rec) {
    if (!rec) return 0;
    if (rec.precise || rec.tier === 'exact') return 3;
    return rec.tier === 'cloud' ? 2 : 1;
  }
  function applyShown(img, raw, rec, noProp) {
    const key = attachKey(raw);
    const exist = shownSync.get(key);
    if (exist && exist !== rec && tierRank(exist) > tierRank(rec)) return;   // 低档不许覆盖高档
    let url = rec.url;
    if (!url) { url = URL.createObjectURL(rec.blob); rec.url = url; }
    const prev = img.dataset.moeUrl;
    img.dataset.moeOrig = raw;
    img.dataset.moeScan = 'decoded';
    img.dataset.moeScanSrc = raw;
    img.dataset.moeUrl = url;
    img.dataset.moeDim = rec.width + 'x' + rec.height;
    img.dataset.moeMeta = rec.hasMeta ? '1' : '0';
    img.dataset.moeTier = rec.tier || (rec.precise ? 'exact' : 'local');
    if (rec.precise) delete img.dataset.moeApprox; else img.dataset.moeApprox = '1';
    if (img.getAttribute('src') !== url) { img.removeAttribute('srcset'); img.src = url; }
    fitDecoded(img, rec.width, rec.height);
    shownSync.set(key, rec);
    if (prev && prev !== url) revokeIfUnused(prev, img);
    if (!noProp) {
      /* 【升级传播】同附件在列表和点开的大图里各有一个 <img>: 云端细解/精确档到达后,
       * 别的 img 若还停在旧档必须一起重套, 否则大图永远停在糊版。 */
      try {
        for (const im of document.querySelectorAll('img[data-moe-url]')) {
          if (im === img) continue;
          const o = im.dataset.moeOrig || '';
          if (!o || attachKey(o) !== key) continue;
          if (im.dataset.moeUrl === url) continue;
          applyShown(im, o, rec, true);
        }
      } catch (e) {}
    }
    tagAvatar(img, 'decoded', !!rec.hasMeta);
  }

  /** 同一份 objectURL 可能同时显示在列表和大图里 → 没人用了才收回内存 */
  function revokeIfUnused(url, keep) {
    if (!url) return;
    try {
      for (const im of document.querySelectorAll('img[data-moe-url]')) {
        if (im === keep) continue;
        if (im.dataset.moeUrl === url) return;
      }
    } catch (e) { return; }
    try { URL.revokeObjectURL(url); } catch (e) {}
  }

  /** 精确版上屏 (下载链 / 手动解码走这里) */
  function applyDecoded(img, raw, r) {
    r.precise = true;
    r.tier = 'exact';
    applyShown(img, raw, r);
  }

  /** 即时置换: 新 img 插入的同一个任务里就把 src 换掉 (不等 await)
   * 解决【点开大图先闪一下混淆图】: 大图与缩图同一个附件路径, 直接拿现成的 objectURL。
   * 返回 true = 已处理完, 不需要再走异步还原。 */
  function swapIfKnown(img) {
    /* 【关键防循环】已接管的图直接跳: 刚写完 src 后 currentSrc 仍是旧地址 →
     * 又命中同步表 → 又写一次 src → 死循环 (DOM 规范: setAttribute 不做相等短路)。 */
    if (img.dataset.moeScan === 'decoded' && img.dataset.moeUrl === img.getAttribute('src')) return true;
    let raw = img.currentSrc || img.src || '';
    if (!raw || /^(blob:|data:)/.test(raw)) raw = origUrlFor(img) || img.dataset.moeOrig || '';   // 2026+ blob: 渲染 (扫过清理后靠 dataset 回落)
    if (!raw || !isAttachment(raw)) return false;
    const hit = shownSync.get(attachKey(raw));
    if (!hit || !hit.url) return false;
    applyShown(img, raw, hit);
    return true;
  }
  /* ---------- 视窗优先的解码队列 ----------
   * 【高楼层卡死的根因】滚到楼上时一屏涌入几十张历史图, 旧版对【所有】附件图
   *   同时发起预筛+全图抓取, 没有并发上限 → 代理/连接池瞬间被挤满,
   *   每笔都爬到超时 → 看上去就是「高楼层之后不解码了」。
   * 修法:
   *   1. 离视窗超过两屏的图【不抓】(滚近了下一轮扫描自然轮到, 不浪费带宽)
   *   2. 剩下的按【到视窗的距离】排序 → 视窗里的永远先解
   *   3. 全局并发上限 MAX_INFLIGHT, 超出的留到下一轮 (扫描每 1.2s 就跑)
   * 视窗判定用 getBoundingClientRect + innerHeight: 扫描本来就周期性跑,
   *   不需要再养一个 IntersectionObserver。 */
  const MAX_INFLIGHT = 8;
  const VIEW_BURST = 6;      // 视口内的图可以突破上限的额外额度 (当前页面必须优先出图)
  let inflight = 0;
  /* 【2026-12 队列化】旧版一次扫描把候选铺满 inflight, 谁先完成都不会补位,
   *   必须等下一轮扫描 (2.4s) 才继续 → 图多时体感就是"解码很慢"。
   *   改成常驻队列: 每一笔落地立刻补位, 扫描只是往队列里加活。 */
  const decodeQueue = [];    // [{img, raw, orig, dist, at}]
  const DECODE_WATCHDOG_MS = 120000;   // 旧 20s 会误杀慢网(云端 avif 可能几十秒); 真正卡死由 fetchImg 15s 空闲超时兜底
  /* 【角标时序】主人 2026-12 要求:
   *   查出来是混淆图 → 立刻挂「解码中」(不等解码完成)
   *   超时还没下来 → 换成「解码失败」
   * moeKnown = 预筛已经确认为混淆图的附件 (按附件路径), 用来把 pending 尽快转成 decoding。
   * 超时从【首次确认是混淆图】开始计, 不是从入队计 —— 排队本身不该算失败。 */
  const moeKnown = new Set();
  const DECODE_FAIL_MS = 30000;   // 确认是混淆图后 30s 还没出图 → 角标改「解码失败」
  function markMoe(img, key) {
    try {
      if (!img || !img.dataset) return;
      if (key) moeKnown.add(key);
      const s = img.dataset.moeScan;
      if (s === 'decoded' || s === 'decoding' || s === 'failed') return;   // failed 不再跳回 decoding, 角标不要闪
      if (s === 'bad-salt' || s === 'resized') return;
      img.dataset.moeScan = 'decoding';
      if (!img.dataset.moeT0) img.dataset.moeT0 = String(Date.now());
      retagSoon(60);
    } catch (e) {}
  }
  /** 扫一遍把 pending→decoding、耗时超标的 decoding→failed (retagAll 里调, 250ms 节流已够) */
  function sweepDecodeBadges() {
    let dirty = false;
    try {
      for (const img of document.querySelectorAll('img[data-moe-scan="pending"]')) {
        const raw = img.dataset.moeScanSrc || '';
        if (!raw) continue;
        if (moeKnown.has(attachKey(toOriginalUrl(raw)))) { markMoe(img, ''); dirty = true; }
      }
      const now = Date.now();
      for (const img of document.querySelectorAll('img[data-moe-scan="decoding"], img[data-moe-scan="failed"]')) {
        const t0 = +(img.dataset.moeT0 || 0);
        if (!t0) { img.dataset.moeT0 = String(now); continue; }
        if (img.dataset.moeScan === 'decoding' && now - t0 > DECODE_FAIL_MS) { img.dataset.moeScan = 'failed'; dirty = true; }
      }
    } catch (e) {}
    return dirty;
  }

  /* 【死锁修复】丢弃一个 job 时必须把它身上的 pending 标记清掉。
   * 旧版只 continue 不清理 → 该 img 的 dataset.moeScan 永远停在 'pending',
   * 而 scanImages 对「标记在 + src 没变」的图直接跳过 → 这张图【再也不会入队】,
   * 表现正是「下面那张解好了, 上面那张一分钟都没解」(实锤)。 */
  function dropJob(job) {
    try {
      if (job && job.img && job.img.dataset) {
        const st = job.img.dataset.moeScan;
        if (st === 'pending' || st === 'decoding' || st === 'retry') {
          delete job.img.dataset.moeScan;
          delete job.img.dataset.moeScanSrc;
          delete job.img.dataset.moeT0;
        }
      }
    } catch (e) {}
  }
  function pumpDecode() {
    while (decodeQueue.length) {
      const job = decodeQueue[0];
      if (!job.img || !job.img.isConnected) { decodeQueue.shift(); dropJob(job); continue; }
      const view = job.dist <= 0;
      if (inflight >= MAX_INFLIGHT + (view ? VIEW_BURST : 0)) break;
      decodeQueue.shift();
      inflight++;
      runWithWatchdog(job).finally(() => { inflight--; pumpDecode(); });
    }
  }
  /* 看门狗: 某个环节 (createImageBitmap / CompressionStream / 网络) 卡住不回,
   *   这一段既不结束也不报错 → 并发槽位被永久占住, 后面的图全排队等死。
   *   超时就把标记清掉放它重试, 槽位归还。 */
  function runWithWatchdog(job) {
    let timer = 0;
    const guard = new Promise((res) => { timer = setTimeout(() => res('timeout'), DECODE_WATCHDOG_MS); });
    return Promise.race([runDecode(job), guard]).then((v) => {
      if (v === 'timeout') { stamp('last', 'watchdog'); dropJob(job); }
    }).finally(() => { try { clearTimeout(timer); } catch (e) {} });
  }
  function queueDecode(img, raw, dist) {
    img.dataset.moeScan = 'pending';
    img.dataset.moeScanSrc = raw;
    const orig = DEV_ANY_IMAGE && !isAttachment(raw) ? raw : toOriginalUrl(raw);
    const job = { img, raw, orig, dist: dist | 0, at: Date.now() };
    if (job.dist <= 0) {
      /* 【视口插队】当前页面里的图直接放队首: 远处的历史图不能挡住眼前这张 */
      let i = 0;
      while (i < decodeQueue.length && decodeQueue[i].dist <= 0) i++;
      decodeQueue.splice(i, 0, job);
    } else {
      decodeQueue.push(job);
      decodeQueue.sort((a, b) => a.dist - b.dist);
    }
    pumpDecode();
  }
  /** 【重签重试】403 / 超时多半是签名过期或一次抖动 —— 页面锚点上的 href 是最新签的,
   *  拿它重新算一次原图地址再试一遍, 比干等 2s 退避快得多, 也比等 60s 才放弃靠谱。
   *  每张图只重签一次 (dataset.moeResigned), 失败照旧进退避。 */
  function resignUrl(img, orig) {
    try {
      if (!img || img.dataset.moeResigned === '1') return '';
      const fresh = origUrlFor(img);
      if (!fresh) return '';
      const u = toOriginalUrl(fresh);
      if (!u || u === orig) return '';
      img.dataset.moeResigned = '1';
      return u;
    } catch (e) { return ''; }
  }
  /** 还原图地址: 向媒体代理要【编码图原尺寸】的 avif/webp, 不是页面上那张小缩略图。
   *  实测 (2026-12, 1304×2072 的喵图):
   *    页面缩略图 512 宽 → 87KB, 只能解出 421×754 (糊)
   *    原尺寸 1304 宽   → 337KB, 解出 1072×1920 (= 原图分辨率, MAE 2.8/255)
   *  也就是多花 250KB 换 2.5 倍像素 —— 5 秒而不是 86 秒, 而且不糊。
   *  注意: 只带 width 会被代理忽略, 必须 width+height 一起给。 */
  function fastUrlFor(orig, w, h, tile, ext) {
    try {
      const u = new URL(orig, location.href);
      /* 外站 images-ext 代理原图：让它转成【原尺寸】webp（约 1.8MB，对比原 PNG 24MB），
       * 尺寸仍与编码图完全一致 → decodePreview 走 S=1 双射快路径，肉眼无损。 */
      if (isExternalProxy(orig)) {
        u.search = '';
        u.searchParams.set('format', ext || 'webp');
        return u.href;
      }
      if (!/^cdn\.discordapp\.com$/i.test(u.hostname)) return '';
      const T = tile || Core.v3TileSize(w, h);
      const F = Core.V3_FRAME || 12;
      const encW = Math.ceil(w / T) * T + 2 * F;
      const encH = Math.ceil(h / T) * T + 2 * F;
      u.hostname = 'media.discordapp.net';
      u.searchParams.set('width', String(encW));
      u.searchParams.set('height', String(encH));
      u.searchParams.set('format', ext || 'avif');
      return u.href;
    } catch (e) { return ''; }
  }
  /** 精确字节的来源链 (点开大图 / 下载 / 手动解码时用):
   *  ① media 代理的 webp 无损 (RIFF 块 = VP8L): 实测 2.54MB vs 原图 PNG 3.95MB,
   *     解出来与 PNG 逐像素一致 (MAE 0.000) —— 省 36% 流量, 像素不变
   *  ② 原图 PNG
   *  【必须自证】代理若忽略了 quality=lossless 就会回 VP8 (有损) ——
   *  直接看 RIFF 第 12~15 字节的块类型: VP8L 才是真无损, VP8 立刻弃用改走 PNG。 */
  function webpLosslessUrl(orig) {
    try {
      /* 外站 images-ext 代理支持 quality=lossless webp（VP8L，实测 13.7MB vs PNG 24.4MB） */
      if (isExternalProxy(orig)) {
        const eu = new URL(orig, location.href);
        eu.search = '';
        eu.searchParams.set('format', 'webp');
        eu.searchParams.set('quality', 'lossless');
        return eu.href;
      }
      const u = new URL(orig, location.href);
      if (!/^cdn\.discordapp\.com$/i.test(u.hostname)) return '';
      u.hostname = 'media.discordapp.net';
      u.searchParams.delete('width');
      u.searchParams.delete('height');
      u.searchParams.delete('quality');
      u.searchParams.set('format', 'webp');
      u.searchParams.set('quality', 'lossless');
      return u.href;
    } catch (e) { return ''; }
  }
  function isVp8l(bytes) {
    try {
      if (!bytes || bytes.length < 16) return false;
      if (String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== 'RIFF') return false;
      return String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]) === 'VP8L';
    } catch (e) { return false; }
  }
  async function fetchExactBytes(orig, ctl) {
    if (cfg.losslessExact !== false) {
      const u = webpLosslessUrl(orig);
      if (u) {
        const fr = await fetchImg(u, null, { ctl }).catch((e) => ({ ok: false, error: String(e) }));
        if (fr && fr.ok && fr.bytes && isVp8l(fr.bytes)) {
          stamp('exact', 'webp无损 ' + Math.round(fr.bytes.length / 1024) + 'KB');
          return fr;
        }
        stamp('exact', '无损不可用:' + ((fr && (fr.error || '不是VP8L')) || '?'));
      }
    }
    return fetchImg(orig, null, { ctl, omit: isExternalTarget(orig) }).catch((e) => ({ ok: false, error: String(e) }));
  }

  /** 【还原图上屏】本地已有字节 → 原尺寸 avif（视觉无损）。
   *  返回 true = 屏幕上已经是还原图。
   *  这条路不下载“原图”: 本地字节走 blob / HTTP 缓存, 高清那份是 ~450KB 的 avif。
   *  逐像素精确的原图只在【下载】时才拉 (见 decodeUrl)。 */
  let avifBroken = false;      // 浏览器/代理解不了 avif 时置位, 后续直接走 webp
  let previewSeq = [];         // 最近几次上屏源 (诊断面板可见, 用于确认本地档→高清档顺序)
  async function decodeFast(img, raw, orig) {
    if (!img) return false;
    if (img.dataset.moeScan === 'decoded' && !img.dataset.moeApprox) return true;   // 已经是精确版
    const pre = await prefilter(orig).catch(() => 'retry');
    if (pre !== 'moe') return false;                 // legacy 图没有 w/h, 解不出网格
    markMoe(img, attachKey(orig));                    // 已确认是混淆图 → 角标立刻挂「解码中」
    const mk = markerCache.get(attachKey(orig));
    if (!mk || !mk.saltOk || !mk.w || !mk.h) return false;
    let ok = false;
    /* ⓪ 【白捡的 S=1】预筛要的是前 128 字节, 但 CDN 有时不吃 Range 会把整份编码图回给我们
     *    (prefilter 已存进 fullBytes)。这份字节就是完整原图 → 直接走精确解码, 零额外流量。
     *    以前这些字节只在下「下载」时才会被用掉, 列表里白白把 512 宽缩略图放大着看。 */
    if (fullBytes.has(attachKey(orig))) {
      try {
        const r0 = await decodeUrl(orig, true);
        if (r0 && r0.status === 'decoded' && r0.blob) {
          applyDecoded(img, raw, { url: URL.createObjectURL(r0.blob), width: r0.width, height: r0.height, hasMeta: !!r0.hasMeta });
          stamp('preview', '预筛白捡整图 → 精确 ' + r0.width + 'x' + r0.height);
          return true;
        }
      } catch (e) { stamp('preview', 'full-bytes:' + ((e && e.message) || '?')); }
    }
    /* ① 本地已有字节 (blob / HTTP 缓存) —— 零下载, 先让屏幕上有画面 */
    const loc = await localBytes(img, raw);
    let pv = null;
    if (loc) {
      const fromLoc = loc.from + (loc.size ? ' ' + Math.round(loc.size / 1024) + 'KB' : '');
      pv = loc.low
        ? await applyPreviewLow(img, raw, orig, mk, loc.low, fromLoc, 'local')
        : await applyPreviewBytes(img, raw, orig, mk, loc.bytes, fromLoc, 'local');
    }
    if (pv && pv.scale <= 1.15) return true;         // 本地就够清 → 不必再要高清
    ok = !!pv;
    /* ② 原尺寸 avif (~450KB) —— 视觉无损。失败就留着本地那份凑合; 绝不回退拉原图 */
    const got = await fetchPreviewSource(orig, mk);
    if (got && got.low) { const pv2 = await applyPreviewLow(img, raw, orig, mk, got.low, got.from, 'cloud'); if (pv2) ok = true; }
    /* 外站嵌入图没有 Discord 媒体代理的 avif/webp 档，只能直接取目标原图做精确解码。 */
    if (!ok && isExternalTarget(orig)) {
      try {
        const r1 = await decodeUrl(orig, true);
        if (r1 && r1.status === 'decoded' && r1.blob) {
          applyDecoded(img, raw, r1);
          stamp('preview', '外链原图 → 精确 ' + r1.width + 'x' + r1.height);
          return true;
        }
      } catch (e) { stamp('preview', 'ext-exact:' + ((e && e.message) || '?')); }
    }
    return ok;
  }

  /** 预览字节的【本地】来源: 不发请求就能拿到的那些
   *  - blob: → Discord 2026+ 用 blob 渲染; 【不能用 fetch(blob:)】:
   *    Firefox 内容脚本的 fetch 受页面 CSP 约束, Discord 的 connect-src 里没有 blob: →
   *    NetworkError (实测); 但同源 blob 的 <img> 画进 canvas 不受 CSP 影响且不污染画布。
   *  - http 缩略图 → 当前显示的那张 img URL (已在内存/缓存), force-cache 零网络。
   *  - CDN 原图 URL → 只有性能时间线确认浏览器抓过才 force-cache;
   *    否则 force-cache 在无缓存时仍会发请求 → 静默下 2.6~4MB 原图。
   *  【为何一般不能 canvas 读跨域图】非 CORS 的 http 图会把 canvas 污染,
   *  getImageData 抛 SecurityError —— 只有 blob: 同源图可以。 */
  function imageToImageData(img) {
    try {
      const w = img.naturalWidth || 0, h = img.naturalHeight || 0;
      if (!w || !h) return null;
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(img, 0, 0, w, h);
      return g.getImageData(0, 0, w, h);
    } catch (e) { stamp('preview', 'img2data:' + ((e && e.message) || '?')); return null; }
  }
  /** 浏览器是否真的抓过这个 URL (资源时间线里有条目才算)。 */
  function wasFetched(u) {
    try {
      const es = performance.getEntriesByType('resource');
      for (let i = 0; i < es.length; i++) if (es[i].name === u) return true;
    } catch (e) {}
    return false;
  }
  async function localBytes(img, raw) {
    const s = (img && (img.currentSrc || img.src)) || '';
    const tries = [];
    if (/^blob:/i.test(s)) {
      if (img && !img.naturalWidth && typeof img.decode === 'function') {
        try { await Promise.race([img.decode(), new Promise((r) => setTimeout(r, 1200))]); } catch (e) {}
      }
      const low = imageToImageData(img);
      if (low) return { low, from: 'blob', size: 0 };
      tries.push({ url: s, from: 'blob', opts: undefined });
    }
    if (/^https?:/i.test(s) && isAttachment(s)) tries.push({ url: s, from: 'img', opts: { cache: 'force-cache', credentials: 'omit' } });
    if (raw && /^https?:/i.test(raw) && raw !== s && wasFetched(raw)) tries.push({ url: raw, from: 'cache', opts: { cache: 'force-cache', credentials: 'omit' } });
    for (const t of tries) {
      try {
        const r = await fetch(t.url, t.opts);
        if (!r || !r.ok) continue;
        const ab = await r.arrayBuffer();
        if (ab.byteLength > 100) return { bytes: new Uint8Array(ab), from: t.from, size: ab.byteLength };
      } catch (e) { stamp('preview', 'local:' + t.from + ':' + ((e && e.message) || '?')); }
    }
    return null;
  }

  /** ImageData → 还原图上屏（近似版）; 返回 pv（含 scale）或 null */
  async function applyPreviewLow(img, raw, orig, mk, low, from, tier) {
    tier = tier || 'local';
    /* tile 用 moEg 第 5 字节带出的权威 T (新图); 老图/未知才交给 decodePreview 按比例拟合 */
    const pv = Core.decodePreview(low, { w: mk.w, h: mk.h, salt: cfg.salt, tile: mk.T || undefined, denoise: cfg.previewDenoise !== false });
    if (!pv || !pv.ok) { stamp('preview', (from || '?') + ':' + (pv && pv.reason)); return null; }
    const key = attachKey(orig);
    const cur = shownSync.get(key);
    if (cur && (cur.precise || (cur.tier === 'cloud' && tier !== 'cloud'))) return pv;
    const blob = await FMT.imageDataToBlob(pv, 'image/png');
    const url = URL.createObjectURL(blob);
    const cur2 = shownSync.get(key);   // await 之后再确认一次, 防 TOCTOU 近似档盖精确/云端档
    if (cur2 && (cur2.precise || (cur2.tier === 'cloud' && tier !== 'cloud'))) { try { URL.revokeObjectURL(url); } catch (e) {} return pv; }
    applyShown(img, raw, { url, width: pv.width, height: pv.height, precise: false, tier, hasMeta: false });
    const msg = pv.width + 'x' + pv.height + ' S=' + pv.scale.toFixed(2) + ' T=' + pv.tile + ' 源=' + (from || '?') + (pv.denoised ? ' 降噪' : '');
    stamp('preview', msg);
    try {
      previewSeq.push((from || '?') + ' T=' + pv.tile);
      if (previewSeq.length > 4) previewSeq = previewSeq.slice(-4);
      stamp('previewSeq', previewSeq.join(' → '));
    } catch (e) {}
    return pv;
  }
  async function applyPreviewBytes(img, raw, orig, mk, bytes, from, tier) {
    let low;
    try { low = await FMT.blobToImageData(new Blob([bytes])); }
    catch (e) { stamp('preview', (from || '?') + ':decode'); return null; }
    return applyPreviewLow(img, raw, orig, mk, low, from, tier);
  }

  /** 网络链: 原尺寸 avif (451KB) → webp 有损 (337KB); 不再回退 CDN 原图。 */
  async function fetchPreviewOne(orig, mk) {
    const exts = isExternalProxy(orig) ? ['webp'] : ['avif', 'webp'];
    for (const ext of exts) {
      if (ext === 'avif' && avifBroken) continue;      // 本页已知解不了就省掉这 451KB
      const u = fastUrlFor(orig, mk.w, mk.h, mk.T || undefined, ext);
      if (!u) continue;
      const fr = await fetchImg(u, null, {});
      if (!fr.ok || !fr.bytes || !fr.bytes.length) { stamp('preview', ext + ':' + (fr.error || 'empty')); continue; }
      try {
        /* 只解码一次, 直接复用 ImageData 上屏 (旧版先解码校验再解第二遍) */
        const low = await FMT.blobToImageData(new Blob([fr.bytes], { type: fr.mime || 'image/' + ext }));
        return { low, from: ext + ' ' + Math.round(fr.bytes.length / 1024) + 'KB' };
      } catch (e) {
        stamp('preview', ext + ':decode');
        if (ext === 'avif') { avifBroken = true; stamp('avifBroken', '1'); }
      }
    }
    /* 旧版最后一环取 raw, 但 2026 blob DOM 里 raw 是去参数的 cdn 原图 → 会自动下几 MB 原图。
     * 违背「原图只在下载时拉」, 删掉: 云端 avif/webp 都失败就保留本地粗解 / 角标失败。 */
    return null;
  }
  const previewInflight = new Map();   // attachKey → Promise: 同一附件多 <img> 并发去重
  function fetchPreviewSource(orig, mk) {
    const key = attachKey(orig);
    if (previewInflight.has(key)) return previewInflight.get(key);
    const p = fetchPreviewOne(orig, mk).finally(() => { previewInflight.delete(key); });
    previewInflight.set(key, p);
    return p;
  }

  function schedulePreviewRetry(img, orig) {
    try {
      const k = attachKey(orig);
      const f = failCount.get(k) || { n: 0 };
      f.n++;
      failCount.set(k, f);
      const wait = Math.min(60000, 2000 * Math.pow(2, Math.min(5, f.n - 1)));
      img.dataset.moeScan = 'retry';
      setTimeout(() => {
        try { if (img.dataset.moeScan === 'retry') { delete img.dataset.moeScan; delete img.dataset.moeScanSrc; } } catch (e) {}
      }, wait);
    } catch (e) {}
  }

  async function runDecode(job) {
    const { img, raw, orig } = job;
    /* 【原图只在下载时拉】列表里做的是: 本地字节 → 原尺寸 avif, 都不是“原图下载”。
     * 视口外的图一行字节都不拉, 标 lazy 等它滚进来。 */
    if (job.dist > 0) {
      img.dataset.moeScan = 'lazy';
      img.dataset.moeScanSrc = raw;
      return;
    }
    /* 关掉「自动还原（视觉无损）」= 完全不自动还原 (options 文案): 不两档也不走原图精确链。 */
    if (cfg.previewDecode === false) {
      img.dataset.moeScan = 'off';
      return;
    }
    let shown = false;
    try { shown = await decodeFast(img, raw, orig); } catch (e) { stamp('preview', 'err:' + (e && e.message)); }
    if (shown) {
      failCount.delete(attachKey(orig));
      stamp('last', 'shown');
      return;
    }
    /* 两档都没出图: 先明确预筛结论, 按结论决定——绝不无条件落回 decodeUrl 拉原图。 */
    const pre = await prefilter(orig).catch(() => 'retry');
    if (pre === 'bad-salt') {
      img.dataset.moeScan = 'bad-salt';
      tagAvatar(img, 'bad-salt', false);
      return;
    }
    if (pre === 'moe') {
      /* 已确认是喵图, 但本地粗解和云端细解都没出图: 保留现有画面, 角标按 30s 规则落「解码失败」,
       * 退避后只重试预览链, 不拉原图精确链。 */
      markMoe(img, attachKey(orig));
      schedulePreviewRetry(img, orig);
      return;
    }
    if (pre === 'retry') { schedulePreviewRetry(img, orig); return; }
    if (pre === 'no') {
      /* 预筛明确不是喵图 → 一字节整图都不拉 (旧版这里无条件 decodeUrl, 普通图全被白下整份) */
      img.dataset.moeScan = 'no';
      return;
    }
    /* 只有 legacy (无 moEg 标记但尺寸吻合旧格式) 才走精确链 */
    let r;
    try { r = await decodeUrl(orig); }
    catch (e) {
      delete img.dataset.moeScan; delete img.dataset.moeScanSrc;
      stamp('err', 'dec:' + (e && e.message));
      return;
    }
    try {
      stamp('last', r.status + (r.error ? ':' + String(r.error).slice(0, 90) : ''));
      if (r.status === 'decoded' && r.blob) {
        failCount.delete(attachKey(orig));
        applyDecoded(img, raw, r);
      } else if (r.status === 'resized') {
        img.dataset.moeScan = 'resized';
        tagAvatar(img, 'resized', false);
      } else if (r.status === 'bad-salt') {
        img.dataset.moeScan = 'bad-salt';
        tagAvatar(img, 'bad-salt', false);
      } else if (r.status === 'fetch-fail') {
        const fresh = resignUrl(img, orig);
        let r2 = null;
        if (fresh) {
          const key2 = attachKey(orig);
          cache.delete(key2);
          prefilterCache.delete(attachKey(fresh));
          try { r2 = await decodeUrl(fresh, false, true); } catch (e) { r2 = null; }
          if (r2 && r2.status === 'decoded' && r2.blob) {
            stamp('resign', 'ok');
            failCount.delete(key2);
            applyDecoded(img, raw, r2);
            return;
          }
          stamp('resign', 'fail:' + ((r2 && (r2.error || r2.status)) || '?').toString().slice(0, 60));
        }
        schedulePreviewRetry(img, orig);
      } else if (r.status === 'not-moe') {
        img.dataset.moeScan = 'no';
      } else {
        img.dataset.moeScan = r.status || 'no';
        if (img.closest('[class*="carouselModal"], [class*="imageDetails"]')) upgradeFullRes(img);
      }
    } catch (e) { stamp('err', 'apply:' + e.message); }
  }
  const failCount = new Map();   // attachKey → {n}: 解码失败退避计数
  let lastScanAt = 0;
  /** 重打标 (角标坐标) 有节流: 滚动/新图会连续踢很多次, 每次都全 DOM 重排就是白烧主线程 */
  let retagTimer = 0, retagAt = 0;
  function retagSoon(cap) {
    if (retagTimer) return;
    /* cap: 最多等多久 (默认 250ms 节流)。「解码中」要快出, 传 60。 */
    const wait = Math.max(0, Math.min(cap > 0 ? cap : 250, 250) - (Date.now() - retagAt));
    retagTimer = setTimeout(() => { retagTimer = 0; retagAt = Date.now(); try { retagAll(); } catch (e) {} }, wait);
  }
  let scanTimer = 0;
  function scanImages() {
    if (!cfg.autoDecode) { stamp('scan', 'off'); return; }
    /* 扫描节流: 队列已经是常驻补位, 频繁重扫只是重复算 rect/选择器。
     * 被节流掉的那一次要补一个延后扫描 —— 否则刚好在这 150ms 里冒出来的新图
     * 要等到下一轮 2.4s 轮询才被发现 (那就成"新图不解码"了)。 */
    const since = Date.now() - lastScanAt;
    if (since < 150) {
      if (!scanTimer) scanTimer = setTimeout(() => { scanTimer = 0; try { scanImages(); } catch (e) {} }, 160 - since);
      return;
    }
    lastScanAt = Date.now();
    /* 【2026-12 高效扫描】不再 querySelectorAll 全文档 (大频道 1.2s 一轮拖死主线程):
     * ① 只扫「消息媒体容器」里的 img (clickableWrapper/mediaArea/imageWrapper + 弹窗)
     * ② 视口 ±50% 余量之外直接不碰 (rect 只对容器算, 数量少一个量级)
     * ③ 新图入场靠 MutationObserver 即时踢, 轮询只是兜底 */
    let imgs;
    try {
      imgs = document.querySelectorAll('[class*="clickableWrapper"] img, [class*="mediaArea"] img, [class*="imageWrapper"] img, [class*="carouselModal"] img, [class*="imageDetails"] img, [data-list-id="chat-messages"] img');
    } catch (e) { stamp('err', 'sel:' + e.message); return; }
    let pend = 0, skip = 0, far = 0;
    const vh = window.innerHeight || 800;
    const vTop = -(vh * 0.5), vBottom = vh * 1.5;   // 视口 ±50% 余量
    const cand = [];
    for (const img of imgs) {
      /* 占位模糊图跳过 (2026+ lazyImg: 占位与真图是两个 <img>, 治占位图会打架) */
      if (/placeholder/i.test(img.className || '')) continue;
      let raw = img.currentSrc || img.src || '';
      if (!raw || /^(blob:|data:)/.test(raw)) raw = origUrlFor(img) || img.dataset.moeOrig || '';   // 2026+ blob: 渲染 (扫过清理后靠 dataset 回落)
      if (!raw) continue;
      if (img.dataset.moeScan === 'decoded') {
        if (img.dataset.moeUrl === img.getAttribute('src')) continue;  // 已接管, 未被覆盖
        // 被 Discord 重渲染覆盖 → 落回下面流程, swapIfKnown 用 shownSync 立刻夺回
      } else if (img.dataset.moeScan && img.dataset.moeScanSrc === raw) {
        /* lazy = 不在视口、还没动手的图, 不能当已处理跳掉。
         * failed = 上一轮超时失败, 一分钟后再给一次机会 (不秒重试, 否则失败一次就变成疯狂重下)。 */
        if (img.dataset.moeScan === 'failed') {
          if (Date.now() - (+img.dataset.moeT0 || 0) > 60000) {
            delete img.dataset.moeScan; delete img.dataset.moeScanSrc; delete img.dataset.moeT0;
          } else continue;
        } else if (img.dataset.moeScan !== 'lazy') continue;
      }
      if (!isAttachment(raw) && !DEV_ANY_IMAGE) {
        img.dataset.moeScan = 'skip'; img.dataset.moeScanSrc = raw; skip++; continue;
      }
      // 这张图之前已经解过 (列表里的缩图) → 同步置换, 不给混淆图任何亮相机会
      if (swapIfKnown(img)) continue;
      // 视口 ±50% 余量 (先对容器算一次, 命中才算图的) —— 弹窗模态恒在视窗内
      let dist = 0;
      try {
        const host = img.closest('[class*="clickableWrapper"], [class*="mediaArea"], [class*="imageWrapper"]') || img;
        const r = host.getBoundingClientRect();
        if (r.bottom < vTop) { far++; continue; }
        if (r.top > vBottom) { far++; continue; }
        dist = r.bottom < 0 ? -r.bottom : (r.top > vh ? r.top - vh : 0);
      } catch (e) {}
      cand.push({ img, raw, dist });
    }
    // 视窗优先: 离视窗越近越先解; 并发挤满就留到下一轮
    cand.sort((a, b) => a.dist - b.dist);
    for (const c of cand) { pend++; queueDecode(c.img, c.raw, c.dist); }
    stamp('scan', 'imgs=' + imgs.length + ' new=' + pend + ' skip=' + skip + ' far=' + far + ' q=' + inflight + ' wait=' + decodeQueue.length);
  }

  /* ---------- 输入框预览: 【先审查 → 再决定混不混】----------
   * 流程铁律 (色情与非色情走同一条路):
   *   图进输入框 → 算感知指纹 → 审查打分 → 得出结论(混/不混)
   *   → 角标显示真实结论 → 用户可点右上角按钮手动推翻
   *   → 上传时 hook 只是【执行】这个已定的结论
   * 绝不允许「先混淆 → 再审查 → 再取消」: 白跑一遍编码, 而且角标会说谎。
   * 角标在左上, 按钮在右上 (主人指定的位置)
   * 指纹 = 尺寸 + 4×4 网格亮度 (对 Discord 的 webp 重压稳定; hook 拿不到 File 名字)
   * -------------------------------------------------- */
  const decisions = [];   // [{fp, obfuscate, score, source, manual}]

  function findDecision(fp) {
    // 指纹可能多命中 (感知哈希不可能零碰撞)
    // 优先级与 review.js resolveAction 保持一致: 手动 > 自动, 同为手动取最新
    let hit = null;
    const better = (a, b) => {
      if (!b) return true;
      if (!!a.manual !== !!b.manual) return !!a.manual;
      if (a.manual) return (a.at || 0) >= (b.at || 0);
      return !!a.obfuscate && !b.obfuscate;
    };
    for (const d of decisions) {
      if (!Core.tagMatches(fp, d.fp)) continue;
      if (better(d, hit)) hit = d;
    }
    return hit;
  }
  function setDecision(fp, v) {
    // 手动操作直接改写当前图自己的条目, 不蹭别人的结论
    // 优先按内容键找 (字节级精确), 没有内容键才退回指纹严格相等
    // at 时间戳: 用户反复切开关时以最后一次为准 (否则取消后仍会发混淆图)
    const stamped = Object.assign({ at: Date.now() }, v);
    let own = null;
    for (const d of decisions) {
      if (stamped.ck && d.ck) { if (d.ck === stamped.ck) { own = d; break; } continue; }
      if (d.fp === fp) { own = d; break; }
    }
    if (own) Object.assign(own, stamped);
    else decisions.push(Object.assign({ fp: fp }, stamped));
    pushDecisions(stamped.manual ? { ck: stamped.ck || '', fp: stamped.fp || fp } : null);
  }
  function pushDecisions(manualFlip) {
    window.postMessage({
      __moe: 1,
      decisions: decisions.map((d) => ({ fp: d.fp, ck: d.ck || '', obfuscate: !!d.obfuscate, manual: !!d.manual, at: d.at || 0 })),
      manualFlip: manualFlip || null,     // {ck} — 手动翻开关: hook 立刻放行还没发的 PUT
    }, '*');
  }

  /** 远端打分: 隔离世界有 chrome API, 让后台代发 (主世界跨域会被 Discord CSP 拦死) */
  function remoteScoreViaBg(img) {
    if (!EXT || !cfg.reviewMode || cfg.reviewMode === 'local') return Promise.resolve(null);
    return new Promise((res) => {
      try {
        const small = FMT.resizeImageData(img, 512);
        chrome.runtime.sendMessage({ action: 'nsfw-check', dataUrl: FMT.imageDataToDataURL(small) }, (r) => {
          res(r && typeof r.score === 'number' ? r.score : null);
        });
      } catch (e) { res(null); }
    });
  }

  /** 审查一张图 → {obfuscate, score, source}; 审查层缺失/异常 → 保守混淆 */
  async function reviewImage(img) {
    const Review = window.__MoeGuardReview;
    if (!Review) return { obfuscate: true, score: 1, source: 'no-review' };
    try {
      return await Review.decide(img, cfg, remoteScoreViaBg);
    } catch (e) {
      stamp('err', 'review:' + e.message);
      return { obfuscate: true, score: 1, source: 'fallback' };
    }
  }

  /* ---------- 预览图开关: 在上传卡另起一个同款胶囊 ----------
   * 主人要的样子: 两个白色胶囊分到卡的两头 ——
   *   【左上角是我们的】(审查分数 + ✕/○ 开关), 右上角是 Discord 原生的(剧透/修改/移除)
   *
   * 定位思路: 不往原生行里塞 (那个行带 translate(25%,-25%), 行一变宽偏移量就跑飞),
   *   而是作为原生定位层的兄弟直接挂在卡的左上角, 用镜像偏移 (-25%,-25%),
   *   与右上角原生胶囊完全对称 → 两边永远顶到卡边, 不用算任何间距。
   * 样式抄原生胶囊与按钮的 className → 背景/圆角/阴影/hover 全部自动一致。
   * -------------------------------------------------- */
  function nativePill(img) {
    const card = img.closest('li[class*="upload"], [class*="uploadContainer"]');
    if (!card) return null;
    const btn = card.querySelector('[class*="actionBar"] [role="button"]');
    if (!btn) return null;
    const pill = btn.parentElement;                       // wrapper = 白色胶囊
    const bar = pill.parentElement;                       // actionBar
    const box = (bar && bar.parentElement) || bar;        // actionBarContainer = 定位锚
    const host = (box && box.parentElement) || card;      // uploadContainer
    return { pill, btnCls: btn.className, host };
  }
  /** 我们自己的胶囊 (不存在则创建, 挂卡的左上角) */
  function moePill(img) {
    const nat = nativePill(img);
    if (!nat) return null;
    const host = nat.host;
    let mine = host.querySelector(':scope > .moe-pill');
    if (!mine) {
      mine = document.createElement('div');
      mine.className = nat.pill.className + ' moe-pill';  // 抄原生胶囊样式
      mine.style.cssText = 'position:absolute;top:0;inset-inline-start:0;' +
        'transform:translate(-25%,-25%);z-index:5;';
      if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
      host.appendChild(mine);
    }
    mine.dataset.btnCls = nat.btnCls;
    return mine;
  }

  /** 找本图自己的结论: 内容键优先 (字节级精确), 否则回落指纹容差匹配 */
  function findDecisionFor(img, fp) {
    const ck = img && img.dataset ? img.dataset.moeCk : '';
    if (ck) {
      for (const d of decisions) if (d.ck === ck) return d;
    }
    return findDecision(fp);
  }

  function renderDecision(img, fp) {
    const pill = moePill(img);
    const btn = pill && pill.querySelector(':scope > .moe-toggle');
    const chip = pill && pill.querySelector(':scope > .moe-chip');
    const d = findDecisionFor(img, fp);
    const on = d ? !!d.obfuscate : true;
    if (btn) {
      btn.textContent = on ? '✕' : '○';
      btn.setAttribute('aria-label', on ? '已开启混淆 (点击改为原图发送)' : '原图发送 (点击改为混淆)');
      btn.title = btn.getAttribute('aria-label');
    }
    if (chip) {
      /* 降级模式: 拿不到预览字节 (无法审查) ——
       * 不能显示“审查中”卡在那里骗人, 直说默认行为。 */
      chip.textContent = img.dataset.moeDegraded && !d ? (on ? '默认·混' : '默认·原')
        : !d ? '审查中'
        : d.manual ? (on ? '手动·混' : '手动·原')
        : d.source === 'always' ? '混淆'
        : String(d.score) + (on ? '·混' : '·原');
    }
  }

  function makeToggle(img, fp) {
    const pill = moePill(img);
    if (!pill) return;
    if (pill.querySelector(':scope > .moe-toggle')) { renderDecision(img, fp); return; }
    const cls = pill.dataset.btnCls || '';

    const chip = document.createElement('div');
    chip.className = 'moe-chip';
    chip.style.cssText = 'display:flex;align-items:center;height:24px;padding:0 6px;' +
      'font:600 10px/24px ' + FONT + ';color:var(--text-muted,#949ba4);white-space:nowrap;pointer-events:none;';

    const btn = document.createElement('div');
    btn.className = (cls ? cls + ' ' : '') + 'moe-toggle';
    btn.setAttribute('role', 'button');
    btn.setAttribute('tabindex', '0');
    btn.style.fontSize = '13px';
    btn.style.fontWeight = '700';
    btn.style.lineHeight = '1';
    /* 【mousedown 就拦】点开关那一刻别让焦点从输入框抢走 (preventDefault
     * 掉 mousedown = 浏览器不给按钮聚焦, 输入框光标原地不动);
     * click 里的焦点归还作兜底。 */
    btn.addEventListener('mousedown', (e) => { e.preventDefault(); }, true);
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const d = findDecisionFor(img, fp);
      const next = !(d && d.obfuscate);
      setDecision(fp, { ck: img.dataset.moeCk || '', obfuscate: next, manual: true });
      renderDecision(img, fp);
      toast(next ? '已改为混淆这张图' : '已取消这张图的混淆 (原图发送)');
      /* 【焦点不丢】点开关会抢走输入框焦点, 用户改完还得手动点回输入框
       * 才能回车发送 —— 直接把焦点还给最近聚焦的 composer (焦点本来就是
       * 在那, 归还是零副作用)。 */
      try {
        const el = (typeof composerEl === 'function') ? composerEl() : null;
        if (el && document.activeElement !== el && el.isConnected) el.focus();
      } catch (err) {}
    }, true);

    pill.append(chip, btn);
    renderDecision(img, fp);
  }

  /* ══════════════════════════════════════════════════════════════
   * 取预览图字节 —— 三条路依次试
   * ══════════════════════════════════════════════════════════════
   * 【Firefox 丢 UI 的真因】
   *   Discord 的预览卡用 <img src="blob:https://discord.com/…">,
   *   这个 blob 是【页面】创建的, 归属页面的 principal。
   *   Chrome 里隔离世界能直接 fetch 它; Firefox 不行 ——
   *   内容脚本与页面是不同 principal, 读页面的 blob URL 直接失败,
   *   preparePreview 抛异常 → 整个 UI(分数角标 + ✕/○ 开关)全都不出现。
   *   (同族问题见 Mozilla bug 1696174: downloads.download 也读不了页面 blob)
   *
   * 三条路:
   *   1. 直接 fetch —— Chromium 走这条, 最快
   *   2. canvas 重绘 —— 图已经渲染在页面里了, 直接从 <img> 画到 canvas 取像素。
   *      不受 principal 限制, 因为根本不发请求。blob: 与页面同源, canvas 不会被污染。
   *   3. 主世界代取 —— 让 hook.js(MAIN world, 与页面同 principal)fetch 后
   *      把 base64 传回来。留作兜底。
   *
   * ⚠️ 路 2 拿到的是 canvas 重编码的 PNG, 字节与原 File 不同 →
   *   内容键(ck)会对不上上传的 PUT。所以走了路 2 就【不算 ck】,
   *   只用感知指纹匹配。指纹是从像素算的, canvas 重绘不改像素, 照样准。
   */
  function canvasBlobFromImg(img) {
    return new Promise((res) => {
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) { res(null); return; }
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        c.getContext('2d').drawImage(img, 0, 0);
        c.toBlob((b) => res(b || null), 'image/png');
      } catch (e) { res(null); }
    });
  }

  /* 让主世界替我们 fetch 页面自己的 blob: URL */
  let mainGrabSeq = 0;
  const mainGrabWaiters = new Map();
  function mainWorldGrab(url) {
    return new Promise((res) => {
      const seq = ++mainGrabSeq;
      const timer = setTimeout(() => { mainGrabWaiters.delete(seq); res(null); }, 4000);
      mainGrabWaiters.set(seq, { res, timer });
      try { window.postMessage({ __moe: 1, grabReq: seq, url }, '*'); }
      catch (e) { clearTimeout(timer); mainGrabWaiters.delete(seq); res(null); }
    });
  }

  async function grabPreviewBlob(img) {
    const url = img.currentSrc || img.src || '';
    // 路 1: 直接 fetch (Chromium)
    try {
      const r = await fetch(url);
      if (r.ok) {
        const b = await r.blob();
        if (b && b.size) { img.dataset.moeGrab = 'fetch'; return b; }
      }
    } catch (e) {}
    // 路 2: canvas 重绘 (Firefox 主力路径)
    const cb = await canvasBlobFromImg(img);
    if (cb && cb.size) { img.dataset.moeGrab = 'canvas'; return cb; }
    // 路 3: 主世界代取
    const mb = await mainWorldGrab(url);
    if (mb && mb.size) { img.dataset.moeGrab = 'main'; return mb; }
    return null;
  }

  /** 预览图就位 → 指纹 + 内容键 → 审查 → 存结论 → 渲染 */
  async function preparePreview(img) {
    try {
      const blob = await grabPreviewBlob(img);
      if (!blob) throw new Error('no-blob');
      /* 【多图同时上传的关键】除了感知指纹, 再算一个字节级内容键。
       * 预览 blob 与上传 PUT 同源于同一个 File → 字节完全一致,
       * 所以内容键能【精确】把“这个开关”绑到“那笔上传”上,
       * 不会像感知指纹那样在多张相似图之间串位。 */
      /* ⚠️ 只有走“直接 fetch / 主世界代取”拿到原字节时才算 ck。
       *   canvas 重绘路径得到的是重编码的 PNG, 字节与原 File 不同 →
       *   算出来的 ck 是假的, 会让 hook 端永远对不上。
       *   宁可不算, 回落感知指纹 (指纹从像素算, canvas 重绘不改像素)。 */
      /* ⚠️ 必须走 FMT.blobToBytes: Firefox 隔离世界里
       * new Uint8Array(await blob.arrayBuffer()) 拿到的是页面 realm 的 buffer 视图,
       * contentKey 里的循环虽然能读, 但一旦下游碰 subarray 就报
       * Permission denied to access property "constructor"。统一拷成本 realm 的。 */
      let ck = '';
      if (img.dataset.moeGrab !== 'canvas') {
        try { ck = Core.contentKey(await FMT.blobToBytes(blob)); } catch (e) {}
      }
      const im = await FMT.blobToImageData(blob);
      const fp = Core.perceptualTag(im);
      img.dataset.moeFp = fp;
      if (ck) img.dataset.moeCk = ck;
      // 只有【本图自己】还没结论时才审查 (按内容键/指纹严格相等判定,
      // 不要因为容差匹配到另一张相近的图就跳过审查)
      let own = null;
      for (const d of decisions) {
        if (ck && d.ck ? d.ck === ck : d.fp === fp) { own = d; break; }
      }
      if (!own) {
        const v = await reviewImage(im);
        setDecision(fp, { ck, obfuscate: v.obfuscate, score: v.score, source: v.source, manual: false });
        stamp('review', v.source + ' ' + v.score + ' → ' + (v.obfuscate ? '混淆' : '原图'));
        tele({ ev: 'review', score: v.score, source: v.source, obfuscate: v.obfuscate });
      }
      makeToggle(img, fp);
    } catch (e) {
      stamp('err', 'prep:' + e.message);
      /* 【不能静默死】拿不到预览字节时, 仍然把 UI 挂上去。
       * 否则用户看到的就是“插件没反应”(Firefox 上就这么丢过 UI)。
       * 没指纹也能翻开关 —— 默认混淆, 点一下就能改成原图发。 */
      try {
        img.dataset.moeDegraded = '1';
        makeToggle(img, img.dataset.moeFp || ('?:' + (img.naturalWidth || 0) + 'x' + (img.naturalHeight || 0)));
      } catch (e2) {}
    }
  }

  function badgeComposerPreviews() {
    if (!cfg.enabled) return;
    try {
      const scopes = document.querySelectorAll('[class*="channelTextArea"], form [class*="uploadArea"], [class*="attachedFiles"]');
      for (const sc of scopes) {
        for (const img of sc.querySelectorAll('img[src^="blob:"], img[src^="data:image"]')) {
          if (img.dataset.moeFp) { makeToggle(img, img.dataset.moeFp); continue; }
          if (img.dataset.moeFpPending) continue;
          img.dataset.moeFpPending = '1';
          preparePreview(img);
        }
      }
    } catch (e) { stamp('err', 'composer:' + e.message); }
  }

  /* ---------- 右键解码弹窗 ---------- */
  let modal = null;
  function closeModal() {
    if (!modal) return;
    try { (modal.__moeUrls || []).forEach((u) => { try { URL.revokeObjectURL(u); } catch (e) {} }); } catch (e) {}
    modal.remove(); modal = null;
  }
  function makeBtn(text, primary) {
    const b = document.createElement('button');
    b.textContent = text;
    b.style.cssText = 'border:none;border-radius:var(--radius-sm,8px);padding:8px 16px;cursor:pointer;' +
      'font:600 14px/16px ' + FONT + ';' +
      (primary
        ? 'background:var(--brand-500,#5865f2);color:#fff;'
        : 'background:var(--interactive-background-hover,rgba(154,158,168,.16));color:var(--text-default,#2e3338);');
    return b;
  }
  function openModal(title, bodyEl, actions) {
    closeModal();
    modal = document.createElement('div');
    modal.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;';
    const box = document.createElement('div');
    box.style.cssText = 'background:var(--background-surface-highest,#fff);color:var(--text-default,#2e3338);' +
      'border-radius:var(--radius-md,12px);max-width:min(88vw,780px);max-height:88vh;padding:16px;' +
      'display:flex;flex-direction:column;gap:12px;box-shadow:var(--shadow-border),var(--shadow-medium);' +
      'font-family:' + FONT + ';';
    const h = document.createElement('div');
    h.style.cssText = 'font:600 16px/20px ' + FONT + ';color:var(--text-default,#2e3338);display:flex;justify-content:space-between;align-items:center;gap:12px;';
    h.textContent = title;
    const x = document.createElement('div');
    x.setAttribute('role', 'button');
    x.setAttribute('tabindex', '0');
    x.setAttribute('aria-label', '关闭');
    x.textContent = '✕';
    x.style.cssText = 'cursor:pointer;color:var(--text-muted,#949ba4);font-size:15px;padding:4px;line-height:1;';
    x.onclick = closeModal;
    h.appendChild(x);
    const body = document.createElement('div');
    body.style.cssText = 'overflow:auto;display:flex;align-items:center;justify-content:center;max-height:70vh;';
    body.appendChild(bodyEl);
    const foot = document.createElement('div');
    foot.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;';
    (actions || []).forEach((a) => foot.appendChild(a));
    box.append(h, body, foot);
    modal.appendChild(box);
    modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
    document.body.appendChild(modal);
  }

  async function decodeUrlModal(rawUrl) {
    /* 右键菜单/长按拿到的可能是 blob: (2026+ 渲染) → 反查原始附件地址 */
    if (!rawUrl || /^(blob:|data:)/.test(rawUrl)) {
      let found = '';
      try {
        for (const im of document.images) {
          if ((im.currentSrc || im.src) === rawUrl) { found = origUrlFor(im); break; }
        }
      } catch (e) {}
      rawUrl = found;
    }
    if (!rawUrl) {
      const e0 = document.createElement('div');
      e0.style.cssText = 'color:var(--text-default,#2e3338);font:400 14px/1.6 ' + FONT + ';text-align:center;padding:20px;max-width:380px;';
      e0.textContent = '找不到这张图的原始附件地址。';
      const b0 = makeBtn('关闭'); b0.onclick = closeModal;
      openModal('解码结果', e0, [b0]);
      return;
    }
    const orig = toOriginalUrl(rawUrl);
    toast('正在解码…', 4000);
    // 手动解码跳过预筛 (用户明确要求就不省流量)
    const r = await decodeUrl(orig, true).catch(() => ({ status: 'error' }));
    if (r.status !== 'decoded') {
      const el = document.createElement('div');
      el.style.cssText = 'color:var(--text-default,#2e3338);font:400 14px/1.6 ' + FONT + ';text-align:center;padding:20px;max-width:380px;';
      el.textContent = r.status === 'resized'
        ? '这是喵图，但当前拿到的是被平台重编码的压缩版，无法无损还原。请先「打开原图」再解码。'
        : r.status === 'fetch-fail'
          ? '图片抓取失败: ' + (r.error || '') 
          : '这张图检测不到喵图标记（不是喵图，或盐值不一致）。';
      const b = makeBtn('关闭'); b.onclick = closeModal;
      openModal('解码结果', el, [b]);
      return;
    }
    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;flex-direction:column;gap:8px;align-items:center;';
    const im = document.createElement('img');
    const imUrl = URL.createObjectURL(r.blob);
    im.src = imUrl;
    im.style.cssText = 'max-width:100%;max-height:66vh;border-radius:var(--radius-sm,8px);';
    const info = document.createElement('div');
    info.style.cssText = 'font:400 12px/16px ' + FONT + ';color:var(--text-muted,#949ba4);';
    info.textContent = `已无损解码 ${r.width} × ${r.height} · ${(r.blob.size / 1024).toFixed(0)} KB` + (r.hasMeta ? ' · 含工作流元数据' : '');
    wrap.append(im, info);
    const dl = makeBtn('下载原图', true);
    dl.onclick = () => { saveBlobDownload(r.blob, 'moeguard-decoded.png'); };
    const c = makeBtn('关闭'); c.onclick = closeModal;
    openModal('解码结果', wrap, [dl, c]);
    try { if (modal) modal.__moeUrls = [imUrl]; } catch (e) {}
  }

  /* ---------- 主世界事件 ---------- */
  window.addEventListener('message', (e) => {
    try {
      if (!e.data || e.data.__moe !== 1) return;
      // 审查代发: 主世界发不了跳域请求(CSP), 由后台代发
      if (typeof e.data.reviewReq === 'number' && e.data.dataUrl) {
        const seq = e.data.reviewReq;
        if (!EXT) { window.postMessage({ __moe: 1, reviewRes: seq, score: null }, '*'); return; }
        try {
          chrome.runtime.sendMessage({ action: 'nsfw-check', dataUrl: e.data.dataUrl }, (r) => {
            const score = r && typeof r.score === 'number' ? r.score : null;
            stamp('review', 'score=' + score + ' err=' + ((r && r.error) || '-'));
            window.postMessage({ __moe: 1, reviewRes: seq, score }, '*');
          });
        } catch (err) {
          window.postMessage({ __moe: 1, reviewRes: seq, score: null }, '*');
        }
        return;
      }
      /* 主世界代取预览 blob 的回包 (Firefox 兵库路 3) */
      if (typeof e.data.grabRes === 'number') {
        const w = mainGrabWaiters.get(e.data.grabRes);
        if (w) {
          clearTimeout(w.timer);
          mainGrabWaiters.delete(e.data.grabRes);
          let blob = null;
          try {
            if (e.data.base64) {
              const bin = atob(e.data.base64);
              const u8 = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
              blob = new Blob([u8], { type: e.data.mime || 'image/png' });
            }
          } catch (err) {}
          w.res(blob);
        }
        return;
      }
      if (!e.data.ev) return;
      const d = e.data;
      tele(d);
      if (d.ev === 'tracked') setTimeout(badgeComposerPreviews, 500);
      if (d.ev === 'encoded') badgeComposerPreviews();
      /* 【文案要说实话】obf=false 就是原图直通, 不能报「已混淆」。
       * 旧版无论换没换体都拼“已混淆上传 · ”+label,
       * label 又可能是“原图” → 凑出「已混淆上传 · 原图」这种矛盾话。 */
      if (d.ev === 'upload-replaced') {
        const kb = d.kb || '';
        toast(d.obf === false ? ('原图直传' + (kb ? ' · ' + kb : ''))
                              : ('已混淆上传' + (kb ? ' · ' + kb : '')), 2600);
      }
      if (d.ev === 'skipped') toast((d.msg || '跳过'), 2200);
      if (d.ev === 'review') toast('审查 ' + (d.source || '') + ' 得分 ' + d.score + ' → ' + (d.obfuscate ? '混淆' : '不混淆'), 2400);
      if (d.ev === 'error') toast(d.msg, 4000);
    } catch (err) {}
  });

  /* ---------- 扩展消息 ---------- */
  if (EXT) {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg) return;
      if (msg.action === 'decode-url') { decodeUrlModal(msg.url); sendResponse({ ok: true }); return true; }
      if (msg.action === 'scan-all') {
        // 强制重扫: 清标记 + 清全部缓存表 (旧版只清两张, shownSync 会把旧图立刻套回来)
        try { for (const rec of shownSync.values()) if (rec.url) URL.revokeObjectURL(rec.url); } catch (e) {}
        cache.clear(); prefilterCache.clear(); markerCache.clear(); fullBytes.clear();
        shownSync.clear(); failCount.clear(); moeKnown.clear(); previewInflight.clear();
        document.querySelectorAll('img[data-moe-scan]').forEach((i) => {
          delete i.dataset.moeScan; delete i.dataset.moeScanSrc; delete i.dataset.moeUrl; delete i.dataset.moeTier;
          delete i.dataset.moeApprox; delete i.dataset.moeT0;
        });
        scanImages();
        sendResponse({ ok: true });
        return true;
      }
      if (msg.action === 'cfg-updated') { syncCfg().then(() => sendResponse({ ok: true })); return true; }
      if (msg.action === 'moe-diag') {
        const out = { ver: DIAG_VER, scanStates: {}, tags: document.querySelectorAll('.moe-msg-tag').length };
        /* 解码队列现场: q=排队中 inflight=正在跑 retry=退避中
         * 「这张图为什么半天不出」有它就能一眼判断是排队、卡死还是抓取失败。 */
        try { out.q = decodeQueue.length; out.inflight = inflight; out.retry = failCount.size; } catch (e) {}
        document.querySelectorAll('img[data-moe-scan]').forEach((i) => {
          const s = i.dataset.moeScan;
          out.scanStates[s] = (out.scanStates[s] || 0) + 1;
        });
        if (diagEl) for (const a of diagEl.getAttributeNames()) {
          if (a.indexOf('data-') === 0) out[a.slice(5)] = diagEl.getAttribute(a);
        }
        // PNG 编码实际走的路径 + 回落原因 (以前被静默吞掉 → Firefox 上查不到首发异常)
        try {
          out.png = (FMT.lastPngPath || '-') + (FMT.crossRealm ? ' xrealm' : '');
          if (FMT.lastFastPngErr) out.fastpng = FMT.lastFastPngErr;
        } catch (e) {}
        // 输入框插入走的哪条通道 (Firefox 上 paste 失效时靠这个定位)
        try { if (diagEl && diagEl.getAttribute('data-insert')) out.insert = diagEl.getAttribute('data-insert'); } catch (e) {}
        /* 表情/贴纸点击到底有没有被我们接过手
         * (v3.6.5 的真坑: 锁信号被自己擦掉 → 根本没劫持, insert 也就永远是空) */
        try { if (diagEl && diagEl.getAttribute('data-hijack')) out.hijack = diagEl.getAttribute('data-hijack'); } catch (e) {}
        // 徽标条定位走的哪条路: img=落在图内 / gutter=图未布局时的回落
        try { if (diagEl && diagEl.getAttribute('data-badge')) out.badge = diagEl.getAttribute('data-badge'); } catch (e) {}
        sendResponse(out);
        return true;
      }
    });
  }
  /* 调试/仿真入口。v3.7.12 之前只挂在非扩展分支上 —— 带 shim 的形态里
   * EXT 为真, 仿真台/面板就什都拿不到, 提到分支外两种形态都有。 */
    window.__MoeUI = { scan: scanImages, badgeComposerPreviews, decodeUrlModal, decodeUrl, toOriginalUrl, isAttachment, reviewImage, tagAvatar, retagAll, downloadModal, enhanceLightbox, removeReportEls, unlockEmoji, addCopyButtons, copyText, emojiUrl: emojiCdnUrl, rawToken: rawEmojiToken, get decisions() { return decisions.slice(); }, get cfg() { return cfg; } };

  /* ---------- 移除举报入口 (主人要求: 整个 Discord 界面去掉举报) ---------- */
  const REPORT_KEYWORDS = ['report', '举报', '報告', '申告'];
  function looksReportish(el) {
    if (!el || el.tagName !== 'BUTTON' && el.tagName !== 'LI' && el.tagName !== 'DIV' && el.tagName !== 'A' && el.tagName !== 'SPAN') return false;
    const a = (el.getAttribute && (el.getAttribute('aria-label') || '')) || '';
    const t = (el.textContent || '').trim();
    const low = a.toLowerCase() + ' ' + t;
    if (!/report|举报|報告|申告/i.test(low)) return false;
    // 只在交互容器内动手: 菜单 / 弹层 / 工具条
    const inMenu = !!el.closest('[role="menu"], [class*="menu"], [class*="popout"], [class*="toolbar"], [class*="actionBar"], [class*="profile"]');
    return inMenu;
  }
  function removeReportEls() {
    if (!document.body) return 0;
    const all = document.querySelectorAll('button[aria-label], [role="menuitem"], [role="button"][aria-label]');
    let n = 0;
    for (const el of all) {
      if (looksReportish(el) && el.parentNode) {
        // 菜单项直接删; 工具条按钮隐藏 (保留布局完整性)
        const inMenu = !!el.closest('[role="menu"], [class*="menu"], [class*="popout"]');
        if (inMenu) { try { el.remove(); } catch (e) {} }
        else {
          try { el.style.display = 'none'; } catch (e) {}
          const wrap = el.closest('[class*="action"], [class*="toolbar"]');
          if (wrap && wrap.children.length <= 2) { try { wrap.style.display = 'none'; } catch (e) {} }
        }
        n++;
      }
    }
    // 用户弹窗里最常见的 Report: 红色/危险按钮文本略; 补充针对 aria-label
    return n;
  }
  function watchReports() {
    try { removeReportEls(); } catch (e) {}
    const mo = new MutationObserver(() => { try { removeReportEls(); } catch (e) {} });
    mo.observe(document.documentElement || document.body, { childList: true, subtree: true });
    setInterval(() => { try { removeReportEls(); } catch (e) {} }, 1500);
  }

  /* ---------- 图片左下方标签: 自己的「已混淆」/ 别人的「已解析」+ 下载原图 ---------- */
  let myUserId = '';
  /** 自己的 user ID: 从左下角账号面板的头像 URL 直接读
   *  比走 /api/v9/users/@me 靠谱得多: 无请求、无权限、不依赖 token
   *  (实测过 fetch @me 在页面与后台都返 401 —— Discord 把 token 存在内存里不走 cookie) */
  function detectMyId() {
    if (myUserId) return myUserId;
    try {
      const panel = document.querySelector('section[class*="panels"], [class*="panels_"], [class*="panels-"]');
      const av = panel && panel.querySelector('img[src*="/avatars/"]');
      const m = av && av.src.match(/\/avatars\/(\d+)\//);
      if (m) { myUserId = m[1]; stamp('me', myUserId); }
    } catch (e) {}
    return myUserId;
  }
  function fetchMyId() { detectMyId(); }

  /* ---------- 消息作者归属 ----------
   * 【带回复的消息会把归属判反】实测 DOM 顺序 (2026-09 拓下来的真页面):
   *     div.message__…hasReply_
   *       └ div.repliedMessage_   → img.replyAvatar_  ← 【被回复者】先出现!
   *       └ div.contents_        → img.avatar_       ← 真正的作者
   *   旧写法 anchor.querySelector('img[src*="/avatars/"]') 命中的是第一个,
   *   也就是被回复者 → 别人回复我时, 他的图被标成「已混淆」。
   *   拓的页面里 8 条带回复的消息, 8 条第一个头像都是 replyAvatar,
   *   其中 1 条被回复者正好是我 → 就是主人看到的那一条。
   *
   * 两道保险 (探针实测过两路都灵):
   *   1. DOM: 只在 contents_ 容器内找, 且排掉 replyAvatar 类名
   *   2. React fiber: 直接读 message.author.id (最准, 头像换了也不影响)
   *      ⚠️ Firefox 隔离世界看不到 DOM 节点上的 React expando:
   *        Object.keys(node) 里根本没有 __reactFiber$… (探针实测 NONE)
   *        必须走 node.wrappedJSObject 穿透 → 才能读到 author.id
   * -------------------------------------------------- */

  /** 拿到能看见 React expando 的那个节点视图 (Firefox 隔离世界 → wrappedJSObject) */
  function pageNode(el) {
    if (!el) return null;
    try { if (el.wrappedJSObject) return el.wrappedJSObject; } catch (e) {}
    return el;
  }

  /** 从 React fiber 读消息作者 id; 拿不到返回 '' */
  function fiberAuthorId(el) {
    try {
      const node = pageNode(el);
      if (!node) return '';
      const key = Object.keys(node).find((k) => k.indexOf('__reactFiber$') === 0);
      if (!key) return '';
      let f = node[key];
      for (let i = 0; i < 14 && f; i++) {
        const p = f.memoizedProps;
        const msg = p && p.message;
        const id = msg && msg.author && msg.author.id;
        if (id) return String(id);
        f = f.return;
      }
    } catch (e) {}
    return '';
  }

  /** 这条消息的作者头像 (排掉被回复者的 replyAvatar) */
  function authorAvatar(scope) {
    if (!scope || !scope.querySelector) return null;
    const box = scope.querySelector('[class*="contents"]') || scope;
    return box.querySelector('img[src*="/avatars/"]:not([class*="replyAvatar"])')
        || scope.querySelector('img[src*="/avatars/"]:not([class*="replyAvatar"])');
  }

  /** 这条消息是不是我发的 → true / false / null(不确定) */
  function isMine(anchor, li) {
    // 路 1: fiber 直读作者 id (不依赖头像存不存在)
    const fid = fiberAuthorId(anchor) || fiberAuthorId(li);
    if (fid) return detectMyId() ? fid === myUserId : null;
    if (!detectMyId()) return null;
    // 路 2: DOM 头像 (排掉 replyAvatar)
    const av = authorAvatar(anchor);
    if (av) {
      const m = av.src.match(/\/avatars\/(\d+)\//);
      if (m) return m[1] === myUserId;
    }
    /* 路 3: 合并组的后续消息根本没头像 → 往上找同组首条。
     * 注意也要排 replyAvatar, 否则翻到上一条的引用头像上依旧会错。 */
    let prev = li && li.previousElementSibling;
    for (let k = 0; k < 30 && prev; k++) {
      const pf = fiberAuthorId(prev);
      if (pf) return pf === myUserId;
      const a = authorAvatar(prev);
      if (a) {
        const m = a.src.match(/\/avatars\/(\d+)\//);
        if (m) return m[1] === myUserId;
      }
      prev = prev.previousElementSibling;
    }
    return null;
  }

  function CLIPS(cs) { return /hidden|clip|auto|scroll/.test(cs.overflow + ' ' + cs.overflowX + ' ' + cs.overflowY); }

  /** 消息级徽标的锚: 图所属的那条消息 (绝不绑头像元素)
   * 为何不绑头像: Discord 把同一人连发的多条消息合并成一组,
   *   后续消息根本没有头像元素 → 绑头像的话第二条以后就没有徽标 (主人踩过)。
   * 一条消息一个徽标 (带图片张数), 不管发几张图、连发几条都不会丢。 */
  function msgAnchor(img) {
    /* 【必须用 closest 而不是 li.querySelector】
     * 原先先拿 li 再向下找第一个 message__ —— 一旦 Discord 在同一个 li 里
     * 放了多个 message 层 (回复引用/转发/系统提示), 第二条的图会被算到第一条头上
     * → 徒标与下载按钮堆到第一条, 第二条看起来“没了”、且下载拿到第一条的图。
     * 用 closest 从图本身往上找, 结果永远是【这张图所属的那条消息】。 */
    return img.closest('[class*="message__"]') || img.closest('li[id^="chat-messages"], li');
  }

  /** 一条消息里【可下载的图】: 已解码的 + 普通附件图
   * 为何不只列已解码的: 一次发 8 张只混淆 1 张时, 只列已解码就只有 1 张
   *   → 看着就是“多选没了”。主人要的是整条消息的图都能选。
   * 尺寸门槛 80px: 排掉头像/表情/徽章图标。 */
  function shotsIn(anchor) {
    if (!anchor) return [];
    return [...anchor.querySelectorAll('img')].filter((i) => {
      if (i.dataset.moeScan === 'decoded') return true;
      const s = i.currentSrc || i.src || '';
      if (!s || /^(blob:|data:)/.test(s)) return false;
      if (!isAttachment(s)) return false;
      return i.getBoundingClientRect().width >= 80;
    });
  }
  /* ---------- 徽标条的样式与定位 ----------
   * 【主人要的位置】角标与下载放在【图片外面】的头像槽里, 就像 Chrome 上看到的那样。
   *   Chrome v3.6.4 实测坐标 (本人用 CDP 量的):
   *       消息容器 1126×419
   *       角标 (16,48) 40×16    ← 头像下方
   *       下载 (16,68) 30×16    ← 再下一行
   *       图片 (72,26) 522×348  ← 从 x=72 开始, 角标完全在图外
   *   所以坐标系本身是对的 —— 不能改成锚图片 (v3.6.6 改错了方向)。
   *
   * 【真正的 bug】老版把两个元素各自 absolute, 各自算 top:
   *       const top = av ? (av.offsetTop + av.offsetHeight + 4) : 2;
   *       tag.style.top = top;  dl.style.top = top + 20;
   *   #15 归属重构删了 av 这个局部变量 → 这行变成 ReferenceError。
   *   它在两个元素【已 append 进 DOM 之后】才执行, 又被外层 catch 吞掉 →
   *   top 永远没写上, 两个 absolute 元素 top:auto 一起塌到同一处 → 重叠。
   *   实页诊断里这条 74 次: err="tag:av is not defined"。
   *   (Chrome 那边看着正常, 是因为装的还是 v3.6.4 —— av 当时还在。)
   *
   * 【修法】位置维持原样 (图外头像槽), 但把“排上下”从手算改成浏览器排:
   *   1. tag 与 dl 装进同一个 flex 列 (.moe-msg-bar, flex-direction:column),
   *      行距交给 gap → 只要算一个 top, 结构上不可能再重叠。
   *   2. top 仍取头像下方, 但头像用现成的 authorAvatar() 拿 (它已排掉 replyAvatar),
   *      且用 rect 差而不是 offsetTop —— offsetParent 不一定是 anchor。
   *   3. 宽度限在头像槽内 (用图片左边缘算可用宽度) → 多张图时文案变长也不会盖到图。
   * -------------------------------------------------- */
  const BAR_BASE = 'position:absolute;left:16px;z-index:5;display:flex;flex-direction:column;' +
    'align-items:flex-start;gap:4px;pointer-events:none;box-sizing:border-box;';
  const CHIP_BASE = 'box-sizing:border-box;' +
    'font:600 10px/16px var(--font-primary),"Segoe UI","Microsoft YaHei",sans-serif;' +
    'padding:0 5px;border-radius:var(--radius-xs,4px);white-space:nowrap;overflow:hidden;' +
    'max-width:100%;' +
    'background:var(--background-surface-highest,#fff);color:var(--text-muted,#949ba4);' +
    'box-shadow:var(--shadow-border),var(--shadow-low);';

  /** 徽标条定位: 图片外侧的头像槽, 头像下方 (没头像就贴顶)
   * 返回走了哪条路 (进诊断印记, 方便实页核对) */
  function placeBar(bar, anchor, img) {
    let top = 2, how = 'top', width = '56px';
    try {
      const ar = anchor.getBoundingClientRect();
      const cs = getComputedStyle(anchor);
      const bt = parseFloat(cs.borderTopWidth) || 0;
      const bl = parseFloat(cs.borderLeftWidth) || 0;
      // 排在头像下方 (合并组的后续消息没头像 → 贴顶)
      const av = authorAvatar(anchor);
      if (av) {
        const vr = av.getBoundingClientRect();
        if (vr.height > 0) { top = Math.round(vr.top - ar.top - bt + vr.height + 4); how = 'avatar'; }
      }
      /* 宽度卡在头像槽内: 图片左边缘 − 左偏移 16 − 2px 富余
       * 不写死 56px 是因为紧凑模式 / 侧边栏开合时槽宽会变。 */
      const ir = img && img.getBoundingClientRect();
      if (ir && ir.width >= 24) {
        const avail = Math.round(ir.left - ar.left - bl) - 16 - 2;
        if (avail >= 36) width = Math.min(avail, 120) + 'px';
      }
    } catch (e) {}
    // 【先比再写】retagAll 每 1.2s 一轮, 相同值也写回去会白白触发样式重算
    const t = top + 'px';
    if (bar.style.top !== t) bar.style.top = t;
    if (bar.style.maxWidth !== width) bar.style.maxWidth = width;
    return how;
  }

  function tagAvatar(img, kind, hasMeta) {
    if (!cfg.badge) return;
    try {
      const anchor = msgAnchor(img);
      if (!anchor) return;
      anchor.dataset.moeTagged = '1';
      if (getComputedStyle(anchor).position === 'static') anchor.style.position = 'relative';

      /* 本条消息里所有被我们处理过的图 (徒标文案只看这些)
       * decoding = 已确认是混淆图、还在还原中; failed = 超时没下来。
       * pending 不进清单: 那只是排队了, 还不知道是不是混淆图, 挂标等于误报。 */
      const shots = [...anchor.querySelectorAll('img[data-moe-scan]')]
        .filter((i) => /^(decoded|resized|bad-salt|decoding|failed)$/.test(i.dataset.moeScan || ''));
      if (!shots.length) return;
      const decoded = shots.filter((i) => i.dataset.moeScan === 'decoded');
      const pending = shots.filter((i) => i.dataset.moeScan === 'decoding');
      const failed = shots.filter((i) => i.dataset.moeScan === 'failed');
      const pickable = shotsIn(anchor);            // 下载弹窗能选的 (含未混淆的附件)

      const li = img.closest('li[id^="chat-messages"], li');
      const mine = isMine(anchor, li);

      const base = decoded.length ? (mine === true ? '已混淆' : '已解析')
        : pending.length ? '解码中'
          : failed.length ? '解码失败'
            : (shots[0].dataset.moeScan === 'resized' ? '需原图' : '喵图');
      const label = shots.length > 1 ? base + ' ' + shots.length : base;
      const anyMeta = decoded.some((i) => i.dataset.moeMeta === '1');

      let bar = anchor.querySelector(':scope > .moe-msg-bar');
      if (!bar) {
        /* 旧版把 tag/dl 直接挂在 anchor 下。扩展热重载 (web-ext reload) 会把
         * content script 再注入一次而页面 DOM 还在 → 不清就会两套共存。 */
        anchor.querySelectorAll(':scope > .moe-msg-tag, :scope > .moe-msg-dl').forEach((e) => e.remove());
        bar = document.createElement('div');
        bar.className = 'moe-msg-bar';
        bar.style.cssText = BAR_BASE;
        anchor.appendChild(bar);
      }

      let tag = bar.querySelector(':scope > .moe-msg-tag');
      if (!tag) {
        tag = document.createElement('div');
        tag.className = 'moe-msg-tag';
        tag.style.cssText = CHIP_BASE;
        bar.appendChild(tag);
      }
      if (tag.textContent !== label) tag.textContent = label;
      tag.title = (mine === true ? '这条消息的图已混淆上传'
        : decoded.length ? '已自动解码为原图'
          : pending.length ? '正在还原（已确认是混淆图）'
            : failed.length ? '还原超时失败，滚回来或点「下载」会重试'
              : '这条消息里是喵图')
        + ' · ' + shots.length + ' 张' + (anyMeta ? ' · 含工作流元数据' : '');

      let dl = bar.querySelector(':scope > .moe-msg-dl');
      if (decoded.length) {
        if (!dl) {
          dl = document.createElement('div');
          dl.className = 'moe-msg-dl';
          dl.setAttribute('role', 'button');
          dl.setAttribute('tabindex', '0');
          // 条本身 pointer-events:none (不挡头像/消息), 只有这个按钮收事件
          dl.style.cssText = CHIP_BASE + 'cursor:pointer;pointer-events:auto;';
          dl.addEventListener('mouseenter', () => { dl.style.color = 'var(--text-default,#2e3338)'; });
          dl.addEventListener('mouseleave', () => { dl.style.color = 'var(--text-muted,#949ba4)'; });
          dl.addEventListener('click', (e) => {
            e.preventDefault(); e.stopPropagation();
            /* 【必须当场取锚】不能用创建时闭包里的 anchor:
             * 徒标只建一次, 后续 retagAll 不重绑事件 → 一旦 Discord 重用这个
             * 消息节点渲染其他内容, 旧闭包就会拿到别条消息的图
             * (主人遇到的“第二个点开看见的是第一个图”)。
             * 现在 tag/dl 包在 .moe-msg-bar 里, parentElement 是那个条而不是
             * 消息了 → 必须 closest 到打了 data-moe-tagged 的消息容器。 */
            const host = e.currentTarget && e.currentTarget.closest('[data-moe-tagged="1"]');
            downloadModal(host || anchor);
          }, true);
          bar.appendChild(dl);
        }
        const dlLabel = pickable.length > 1 ? '下载 ' + pickable.length : '下载';
        if (dl.textContent !== dlLabel) dl.textContent = dlLabel;
        dl.setAttribute('aria-label', pickable.length > 1 ? '下载原图 (可多选)' : '下载原图');
        dl.title = dl.getAttribute('aria-label');
      } else if (dl) { dl.remove(); dl = null; }

      /* 宽度参照: 本条消息里【第一张真正布局出来的图】的左边缘
       * —— 用它把徽标条卡在头像槽内, 保证不盖到图。
       * 不能直接拿 shots[0] —— 惰加载时它的 rect 可能还是 0×0。 */
      const target = shots.find((i) => {
        const r = i.getBoundingClientRect();
        return r.width >= 24 && r.height >= 24;
      }) || shots[0];
      stamp('badge', placeBar(bar, anchor, target) + ' n=' + shots.length);
    } catch (e) { stamp('err', 'tag:' + e.message); }
  }

  /** 保存 Blob: 直接用 blob URL + <a download> 触发浏览器下载。
   *  不再转 dataURL 发给后台 downloads.download —— Firefox 后台读不了页面/内容脚本的
   *  blob，且 dataURL 过大时 downloads.download 静默失败，界面却显示“已下载”。 */
  function saveBlobDownload(blob, name) {
    try {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name || 'moeguard-image.png';
      a.rel = 'noopener';
      a.style.display = 'none';
      (document.body || document.documentElement).appendChild(a);
      a.click();
      setTimeout(() => { try { a.remove(); } catch (e) {} try { URL.revokeObjectURL(url); } catch (e) {} }, 60000);
      return true;
    } catch (e) { toast('下载失败: ' + ((e && e.message) || e), 2500); return false; }
  }

  /** 多选下载弹窗: 一条消息里的每张图各一个勾选框 */
  async function downloadModal(anchor) {
    /* 取【这条消息】的全部附件图 (已解码 + 未混淆的普通图)。
     * 主人反馈的“第二次多选没了”就是因为旧版只列 decoded 的:
     *   一次发 8 张只混淆 1 张 → 清单里只有 1 张, 看着就像没了多选。 */
    const imgs = shotsIn(anchor);
    if (!imgs.length) { toast('这条消息里没找到图片', 2000); return; }

    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;flex-wrap:wrap;gap:10px;justify-content:center;max-width:640px;';
    const boxes = [];
    imgs.forEach((im, k) => {
      const isMoe = im.dataset.moeScan === 'decoded' && !!im.dataset.moeOrig;
      const cell = document.createElement('label');
      cell.style.cssText = 'display:flex;flex-direction:column;gap:6px;align-items:center;cursor:pointer;' +
        'padding:8px;border-radius:var(--radius-sm,8px);background:var(--background-surface-higher,rgba(0,0,0,.03));';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = true;
      cb.style.cssText = 'width:16px;height:16px;accent-color:var(--brand-500,#5865f2);cursor:pointer;';
      const th = document.createElement('img');
      th.src = im.currentSrc || im.src;                  // 已解码的就是 blob, 普通图就是 CDN 缩图
      th.dataset.moeUrl = th.src;                        // 让 revokeIfUnused 看见弹窗里的引用, 防止升级时被撤掉裂图
      th.style.cssText = 'width:120px;height:120px;object-fit:cover;border-radius:var(--radius-xs,4px);' +
        'box-shadow:var(--shadow-border);';
      const cap = document.createElement('div');
      cap.style.cssText = 'font:400 11px/14px ' + FONT + ';color:var(--text-muted,#949ba4);';
      cap.textContent = isMoe
        ? (im.dataset.moeDim || '') + (im.dataset.moeMeta === '1' ? ' · 工作流' : '')
        : '原图';
      cell.append(cb, th, cap);
      wrap.appendChild(cell);
      boxes.push({ cb, img: im, idx: k, isMoe });
    });

    const all = makeBtn('全选/全不选');
    all.onclick = () => {
      const to = !boxes.every((b) => b.cb.checked);
      boxes.forEach((b) => { b.cb.checked = to; });
    };
    const go = makeBtn('下载所选', true);
    go.onclick = async () => {
      const picked = boxes.filter((b) => b.cb.checked);
      if (!picked.length) { toast('没有勾选任何图片', 1800); return; }
      go.disabled = true;
      const total = picked.length;
      let n = 0;
      for (const b of picked) {
        go.textContent = '下载中 ' + (n + 1) + '/' + total;
        try {
          let srcUrl = b.isMoe ? b.img.dataset.moeOrig : (b.img.currentSrc || b.img.src);
          /* 2026+ Discord 用 blob: 渲染普通图；内容脚本在 Firefox 里 fetch 不了页面 blob →
           * 从同容器锚点反查真正的 CDN 原始地址。 */
          if (!b.isMoe && (!srcUrl || /^(blob:|data:)/i.test(srcUrl))) {
            const fromAnc = origUrlFor(b.img) || '';
            if (fromAnc) srcUrl = fromAnc;
          }
          const orig = toOriginalUrl(srcUrl);
          let blob = null;
          if (b.isMoe) {
            const r = await decodeUrl(orig, true);
            if (r.status === 'decoded') blob = r.blob;
          }
          if (!blob) {
            // 未混淆的图 (或解码失败): 直接拿 CDN 原尺寸字节
            const fr = await fetchImg(orig);
            if (fr.ok && fr.bytes && fr.bytes.length) blob = new Blob([fr.bytes], { type: fr.mime || 'image/png' });
          }
          if (!blob) { toast('下载失败: 取不到原图字节', 2200); continue; }
          const name = fileNameOf(srcUrl, b.idx);
          if (!saveBlobDownload(blob, name)) continue;
          n++;
          await new Promise((res) => setTimeout(res, 220));   // 连发太快浏览器会丢
        } catch (e) {}
      }
      toast('已下载 ' + n + ' / ' + total + ' 张', 2600);
      closeModal();
    };
    const c = makeBtn('关闭'); c.onclick = closeModal;
    openModal('下载原图 · 共 ' + imgs.length + ' 张', wrap, [all, go, c]);
  }

  function fileNameOf(url, idx) {
    try {
      const p = new URL(url, location.href).pathname.split('/').pop() || '';
      const stem = p.replace(/\.(png|jpe?g|webp|gif)$/i, '') || ('moeguard-' + (idx + 1));
      return stem.slice(0, 80) + '.png';
    } catch (e) { return 'moeguard-' + (idx + 1) + '.png'; }
  }

  /** 每轮重新贴徽标 (Discord 重渲染会把注入的 DOM 刷掉) */
  function retagAll() {
    try {
      sweepDecodeBadges();          // pending→decoding (查过就打标), decoding 超时→failed
      const seen = new Set();
      for (const img of document.querySelectorAll('img[data-moe-scan="decoded"]')) {
        // Discord 重渲染会把 inline aspect-ratio 刷回混淆图的比例 → 每轮重新校准
        const dim = (img.dataset.moeDim || '').split('x');
        if (dim.length === 2) fitDecoded(img, +dim[0], +dim[1]);
        if (img.closest('[class*="carouselModal"], [class*="imageDetails"]')) continue;  // 大图弹窗不贴徒标
        const a = msgAnchor(img);
        if (a && !seen.has(a)) { seen.add(a); tagAvatar(img, 'decoded', img.dataset.moeMeta === '1'); }
      }
      for (const s of ['resized', 'bad-salt', 'decoding', 'failed']) {
        for (const img of document.querySelectorAll('img[data-moe-scan="' + s + '"]')) {
          if (img.closest('[class*="carouselModal"], [class*="imageDetails"]')) continue;
          const a = msgAnchor(img);
          if (a && !seen.has(a)) { seen.add(a); tagAvatar(img, s, false); }
        }
      }
      // 图/消息被删 → 徽标跟着没
      document.querySelectorAll('[data-moe-tagged="1"]').forEach((a) => {
        if (!a.querySelector('img[data-moe-scan="decoded"], img[data-moe-scan="resized"], img[data-moe-scan="bad-salt"], img[data-moe-scan="decoding"], img[data-moe-scan="failed"]')) {
          a.querySelectorAll(':scope > .moe-msg-bar, :scope > .moe-msg-tag, :scope > .moe-msg-dl').forEach((e) => e.remove());
          delete a.dataset.moeTagged;
        }
      });
      enhanceLightbox();
    } catch (e) {}
  }

  /* ---------- 点开大图 (Discord carousel) 的增强 ----------
   * 两个问题:
   *   1. 大图走的是 layer_xxx > carouselModal, 不在 main 里 → 原来的扫描选择器抓不到
   *      → 点开看到的还是混淆图。已把 modal 加进 MSG_IMG_SEL。
   *   2. Discord 自带滚轮缩放上限很小。这里接管滚轮做 1x–8x 缩放 + 拖拽平移,
   *      并把祖先的 overflow:hidden 放开, 否则放大后被裁。
   * -------------------------------------------------- */
  function enhanceLightbox() {
    const modal = document.querySelector('[class*="carouselModal"]');
    if (!modal) return;
    /* 【挑真正的大图】modal.querySelector('img') 会拿到弹窗里的头像 (40×40)
     * 或徽章图标 (14×14) —— 实测就把缩放装到了头像上。
     * 不能用“宽度≥200”筛: 一张 1024×6000 的长条图按高度缩进弹窗后宽只剩 132px,
     *   直接被排掉 → 长图的滚轮缩放根本没装上 (主人反馈的问题)。
     * 改成按【位置】判: 真正的媒体在 mediaArea 里, 头像/徽章都不在;
     *   再配一个小面积下限排掉图标。 */
    let img = null, best = 0;
    for (const i of modal.querySelectorAll('img')) {
      const w = i.offsetWidth, h = i.offsetHeight;   // 布局尺寸, 不受入场动画的 transform 影响
      if (w < 60 && h < 60) continue;                // 图标级小图
      if (i.closest('[class*="avatar"], [class*="badge"]')) continue;
      const inMedia = !!i.closest('[class*="mediaArea"], [class*="imageWrapper"]');
      const score = (inMedia ? 1e9 : 0) + w * h;     // 媒体区的优先
      if (score > best) { best = score; img = i; }
    }
    if (!img || img.dataset.moeZoom === '1') return;
    img.dataset.moeZoom = '1';
    /* 【点开大图】把已知的还原图同步换上去 (不在这里拉原图 —— 原图只在下载时拉) */
    swapIfKnown(img);
    // 已解码的大图: 把 Discord 按混淆图尺寸写的框校回真实比例
    const dim = (img.dataset.moeDim || '').split('x');
    if (dim.length === 2) fitModal(img, +dim[0], +dim[1]);
    // 普通图 (非喵图): 拉 CDN 原图替掉降采样版 → 长图不再糊
    upgradeFullRes(img);

    // 放开裁剪, 否则放大部分被切掉
    let e = img.parentElement;
    for (let i = 0; i < 5 && e && e !== modal; i++) {
      if (CLIPS(getComputedStyle(e))) e.style.overflow = 'visible';
      e = e.parentElement;
    }
    img.style.transformOrigin = '50% 50%';
    img.style.transition = 'none';
    img.style.willChange = 'transform';
    /* 【超长图清晰化】缩放时用高质量重采样
     * 长条图 (如 1024×6000) 在弹窗里被缩到只有屏幕高, 缩放比不到 0.15,
     * 浏览器默认的快速降采样会把细节洗没 (细字、发丝变成糊块)。
     * 放大时反过来要保边缘 → 分两档切。 */
    img.style.imageRendering = 'high-quality';

    let scale = 1, tx = 0, ty = 0, drag = null;
    const apply = () => {
      img.style.transform = 'translate(' + tx.toFixed(1) + 'px,' + ty.toFixed(1) + 'px) scale(' + scale.toFixed(3) + ')';
      img.style.cursor = scale > 1 ? (drag ? 'grabbing' : 'grab') : '';
      // 缩小时高质重采样 (长图不糊), 放大过 1:1 后用 pixelated 保住像素边缘
      const eff = scale * (img.offsetWidth || 1) / Math.max(1, img.naturalWidth);
      img.style.imageRendering = eff > 1.25 ? 'pixelated' : 'high-quality';
    };
    /* 以光标为定点缩放。推导:
     *   屏幕位置 S = C0 + t + s·p   (C0 = 布局中心, p = 局部坐标, transformOrigin 居中)
     *   缩放前后要让光标下那个点 p 不动, 记 d = S_cursor − C0, k = s'/s:
     *   t' = d − k·(d − t)
     * C0 由当前 rect 中心减去 t 得到 (居中缩放不移动中心)。 */
    const zoomAt = (cx, cy, factor) => {
      const next = Math.min(8, Math.max(1, scale * factor));
      if (Math.abs(next - scale) < 1e-4) return;
      const r = img.getBoundingClientRect();
      const c0x = (r.left + r.right) / 2 - tx;
      const c0y = (r.top + r.bottom) / 2 - ty;
      const dx = cx - c0x, dy = cy - c0y;
      const k = next / scale;
      tx = dx - k * (dx - tx);
      ty = dy - k * (dy - ty);
      scale = next;
      if (scale <= 1.0001) { scale = 1; tx = 0; ty = 0; }
      apply();
    };
    modal.addEventListener('wheel', (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      zoomAt(ev.clientX, ev.clientY, ev.deltaY < 0 ? 1.18 : 1 / 1.18);
    }, { capture: true, passive: false });
    img.addEventListener('mousedown', (ev) => {
      if (scale <= 1 || ev.button !== 0) return;
      ev.preventDefault(); ev.stopPropagation();
      drag = { x: ev.clientX, y: ev.clientY, tx, ty };
      apply();
    }, true);
    window.addEventListener('mousemove', (ev) => {
      if (!drag) return;
      tx = drag.tx + (ev.clientX - drag.x);
      ty = drag.ty + (ev.clientY - drag.y);
      apply();
    }, true);
    window.addEventListener('mouseup', () => { if (drag) { drag = null; apply(); } }, true);
    /* 【拦住 Discord 自带的点击缩放】
     * 主人实测: 单击大图会触发 Discord 自己的 zoom 切换 —— 它会重建
     * 图节点/换回 CDN src, 把我们的解码结果刷掉 → 看到混淆图。
     * 我们自己不接点击不够, 还得把它的拦下来 (滚轮已能完全代替)。
     * 只拦媒体区域的左键点击; 关闭按钮、下载、切下一张都不受影响。 */
    const media = img.closest('[class*="mediaArea"]') || img.parentElement || img;
    const eatClick = (ev) => {
      if (ev.button !== 0 && ev.type !== 'click') return;
      if (ev.target !== img && !img.contains(ev.target)) return;
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
    };
    for (const type of ['click', 'dblclick', 'mouseup', 'pointerup']) {
      media.addEventListener(type, eatClick, true);
    }
  }

  /* ---------- emoji 全解锁 (CSS 去灰 + 点击劫持) ---------- */
  const EMOJI_CSS = `
    /* 去灰 + 恢复可点 (Discord 用 aria-disabled + lockedEmoji 双重标记) */
    [class*="emojiItem"][aria-disabled="true"],
    [class*="emoji"][aria-disabled="true"],
    img[class*="lockedEmoji"],
    button[aria-disabled="true"] img[class*="emoji"] {
      filter: none !important;
      opacity: 1 !important;
      pointer-events: auto !important;
      cursor: pointer !important;
    }
    /* 各种锁图标 (实测拓扑得来的类名) */
    [class*="categoryItemLockIcon"],
    [class*="emojiLockIcon"],
    [class*="emojiLockIconContainer"],
    [class*="nitroTopDividerLockCircle"],
    [class*="lockIcon"],
    [class*="lockedIcon"],
    [class*="premiumIcon"] {
      display: none !important;
    }
    /* 【彩色背景】真正的元凶: categorySectionNitroLocked 带粉紫渐变
     *   包住整个被锁分区 (实测 440x188)。上一版只盯了 upsellContainer,
     *   没盖到它 → 主人反馈“彩色背景还在”。 */
    [class*="categorySectionNitroLocked"],
    [class*="categorySectionNitroDivider"],
    [class*="nitroTopDivider"] {
      background: none !important;
      background-image: none !important;
    }
    /* Nitro 推销位与彩色小标签 */
    [class*="upsellContainer"],
    [class*="topGuildEmojiBadge"],
    [class*="newlyAddedBadge"],
    [class*="tooltipPremiumFooterContainer"],
    [class*="premiumUpsell"],
    [class*="nitroUpsell"] {
      display: none !important;
    }
    /* 被锁表情自身的高亮底色也抹平, 与普通表情一致 */
    button[class*="emojiItem"] {
      background-image: none !important;
    }
    /* 贴纸面板: 去灰 + 去锁标 + 去 Nitro 推销
     * 【黑白滤镜的源头】stickerUnsendable 带 filter:grayscale(1),
     *   它加在 stickerNode 上 (不是 img 也不是 sticker_ 本体) →
     *   上一版只给 img 和 sticker_ img 去 filter, 根本没盖到。 */
    [class*="stickerUnsendable"],
    [class*="stickerNode"],
    [class*="sticker"][aria-disabled="true"],
    [class*="stickerAsset"],
    [class*="sticker_"] img {
      filter: none !important;
      opacity: 1 !important;
      pointer-events: auto !important;
    }
    [class*="stickerLock"],
    [class*="stickerPremium"],
    [class*="premiumSticker"] {
      display: none !important;
    }
  `;
  function unlockEmoji() {
    try {
      let st = document.getElementById('moe-emoji-css');
      if (!st) {
        st = document.createElement('style');
        st.id = 'moe-emoji-css';
        st.textContent = EMOJI_CSS;
        (document.head || document.documentElement).appendChild(st);
      }
    } catch (e) {}
    try {
      /* 【先固化锁信号, 再去掉 aria-disabled】顺序不能反 —— 这就是主人报的
       * 「解锁了的表情插不出链接」的真因, 详见 emojiLocked() 的注释。
       * 【3.7.11 原样回归】主人拍板把表情栏判定回退到 3.7.11: 判锁用
       * Discord 自己的锁信号 (emojiLockIcon / aria-disabled / NitroLocked 分区),
       * 不再自创 guildId 那套 (3.7.18 判不出归属 → 把能用的表情也全转了链,
       * 主人当场骂回来)。真页 2026-11-16 实测: 51 格里 8 格带 emojiLockIcon,
       * aria-disabled 为 0 —— 锁图标就是活信号。 */
      document.querySelectorAll('button[data-type="emoji"], [class*="emojiItem"]').forEach((el) => {
        const host = emojiHost(el);
        markEmojiLock(host);
        // 去掉禁用标记 (Discord 用 aria-disabled 拦点击)
        if (host.getAttribute('aria-disabled') === 'true') host.removeAttribute('aria-disabled');
        if (el !== host && el.getAttribute('aria-disabled') === 'true') el.removeAttribute('aria-disabled');
      });
    } catch (e) {}
  }

  /** 把文本插进 Discord 输入框 (Slate 编辑器)
   * 【实测踩坑记录】Discord 的 Slate 有两份状态: DOM 与内部 model,
   *   两者不同步时以 model 为准 —— 发送时读的是 model。
   *   · execCommand('insertText'): 只改了 DOM, model 完全没动
   *     → 输入框里能看到字, 但发出去是空的 / 或者根本发不出去。
   *   · 伪造 paste: model 真的更新了 —— 但仅限 Chrome, 详见下方。
   *
   * 【Firefox 上发不出去的真因】(152 探针实测, 2026-09)
   *   new ClipboardEvent('paste', { clipboardData: dt })
   *     → 页面端读到 e.clipboardData.types === "" (空!), getData 拿到空字符串
   *   关键: 这不是跨 realm 问题 —— 让【页面 realm 自己】造也一样是空的。
   *   Gecko 的 ClipboardEvent 构造器不实现 clipboardData 这个 init 成员
   *   (Chrome 实现了, 所以旧写法只在 Chrome 能跑)。
   *   → Slate 的 paste 处理器拿到空剪贴板, model 不更新, 发出去就是空。
   *
   * 【修法】造完事件再 Object.defineProperty 把 clipboardData 盖上去。
   *   但在隔离世界里还有两道 realm 关卡 (都是探针里撞出来的):
   *     · 沙箱造的 DataTransfer 盖上去 → 页面读出来 types 仍为空
   *       → 必须用页面 realm 的构造器 new PAGEW.DataTransfer()
   *     · new PAGEW.ClipboardEvent(type, 沙箱init)
   *       → Permission denied to access property "bubbles"
   *       → init 字典必须先 cloneInto 到页面 realm
   *
   * 四条通道依次尝试, 哪条真的改动了编辑器就用它:
   *   1. paste (Slate 官方处理路径, 最可靠)
   *   2. beforeinput + dataTransfer (insertFromPaste)
   *   3. beforeinput + data (insertText)
   *   4. execCommand (只改 DOM, 兵库)
   * 四条在 Firefox 152 探针里都验证过能写进 model。 */
  /* 【编辑消息时表情插错框的修复】点击表情面板按钮会把焦点从输入框抢走,
   *   activeElement 不再是任何 textbox → 旧写法按 DOM 顺序挑第一个可见输入框,
   *   永远挑中主输入栏 → 编辑消息时点的表情插进了主输入栏。
   *   记下【最近聚焦过的】输入框: 编辑模式下用户最后碰的就是编辑框 (Discord
   *   进编辑模式会自动聚焦它), 主栏同理。 */
  let lastFocusedBox = null;
  try {
    document.addEventListener('focusin', (e) => {
      const t = e.target;
      if (t && t.getAttribute && t.getAttribute('contenteditable') === 'true' &&
          t.getAttribute('role') === 'textbox') lastFocusedBox = t;
    }, true);
  } catch (e) {}
  function composerEl() {
    /* 优先拿正在输入的那个: 回复模式/子区会同时存在多个 textbox,
     * 拿错了就把链接插到不可见的那个里 —— 看着就是“没反应”。
     * (Discord 的搜索框是 role="combobox", 不会误命中) */
    const act = document.activeElement;
    if (act && act.getAttribute && act.getAttribute('contenteditable') === 'true' &&
        act.getAttribute('role') === 'textbox') return act;
    // 焦点被表情面板抢走时: 用最近聚焦过的输入框 (编辑框优先场景)
    if (lastFocusedBox && lastFocusedBox.isConnected) {
      try {
        const lr = lastFocusedBox.getBoundingClientRect();
        if (lr.width > 0 && lr.height > 0) return lastFocusedBox;
      } catch (e) {}
    }
    const list = document.querySelectorAll('[contenteditable="true"][role="textbox"], [class*="slateTextArea"][contenteditable="true"], textarea[role="textbox"]');
    const vis = [];
    for (const el of list) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) vis.push(el);
    }
    /* 编辑框不在 channelTextArea 里: 多个可见输入框且没有聚焦记录时,
     * 优先非主栏的那个 (编辑框), 主栏永远最后兑底。 */
    for (const el of vis) {
      if (!el.closest('[class*="channelTextArea"]')) return el;
    }
    return vis[0] || list[0] || null;
  }

  /* 页面 realm 句柄: Firefox 隔离世界才有; Chrome / 主世界为 null */
  const PAGEW = (function () {
    try { return window.wrappedJSObject || null; } catch (e) { return null; }
  })();
  /** 事件 init 字典 → 页面 realm 读得懂的形式 */
  function pageInit(obj) {
    if (!PAGEW || typeof cloneInto !== 'function') return obj;
    try { return cloneInto(obj, PAGEW); } catch (e) { return obj; }
  }
  function pageCtor(name) {
    return (PAGEW && PAGEW[name]) || window[name] || null;
  }
  /** 页面 realm 的 DataTransfer + 文本 */
  function pageDataTransfer(text) {
    const Ctor = pageCtor('DataTransfer');
    if (!Ctor) return null;
    const dt = new Ctor();
    dt.setData('text/plain', text);
    return dt;
  }
  function caretToEnd(el) {
    try {
      el.focus();
      const sel = window.getSelection();
      if (!sel) return;
      sel.removeAllRanges();
      const r = document.createRange();
      r.selectNodeContents(el);
      r.collapse(false);
      sel.addRange(r);
    } catch (e) {}
  }

  const INSERT_CHANNELS = [
    ['paste', function (input, text) {
      const dt = pageDataTransfer(text);
      const CE = pageCtor('ClipboardEvent');
      if (!dt || !CE) return false;
      const ev = new CE('paste', pageInit({ bubbles: true, cancelable: true }));
      // Gecko 的构造器不认 clipboardData → 造完再盖上去
      try { Object.defineProperty(ev, 'clipboardData', { value: dt, configurable: true }); }
      catch (e) { return false; }
      input.dispatchEvent(ev);
      return true;
    }],
    ['beforeinput-dt', function (input, text) {
      const dt = pageDataTransfer(text);
      const IE = pageCtor('InputEvent');
      if (!dt || !IE) return false;
      const init = pageInit({ bubbles: true, cancelable: true, inputType: 'insertFromPaste' });
      try { init.dataTransfer = dt; } catch (e) { return false; }
      input.dispatchEvent(new IE('beforeinput', init));
      return true;
    }],
    ['beforeinput-text', function (input, text) {
      const IE = pageCtor('InputEvent');
      if (!IE) return false;
      input.dispatchEvent(new IE('beforeinput', pageInit({
        bubbles: true, cancelable: true, inputType: 'insertText', data: text,
      })));
      return true;
    }],
    ['execCommand', function (input, text) {
      caretToEnd(input);
      return !!(document.execCommand && document.execCommand('insertText', false, text));
    }],
  ];

  /** 输入框当前内容指纹 (判断通道是否真的生效) */
  function composerSig(input) {
    try {
      const s = String(input.textContent || input.value || '');
      return s.length + ':' + s.slice(-24);
    } catch (e) { return ''; }
  }
  /* 【必须等一拍再比】Slate 拿到事件后先改内部 model,
   * DOM 由 React 异步重绘 —— dispatchEvent 后立即比 textContent 会看到“没变”,
   * 于是又去试下一条通道 → 最后插两遍。 */
  function tick() { return new Promise((r) => setTimeout(r, 40)); }

  async function insertIntoComposer(text) {
    const input = composerEl();
    if (!input) return false;
    caretToEnd(input);
    /* 逐条试, 哪条让输入框真的变了就停。
     * 不能只看 dispatchEvent 有没报错 —— 那个永远成功,
     * Firefox 上正是「事件发出去了但剪贴板是空的」。 */
    for (const pair of INSERT_CHANNELS) {
      const name = pair[0], fn = pair[1];
      const before = composerSig(input);
      let ok = false;
      try { ok = fn(input, text); } catch (e) { ok = false; }
      if (!ok) continue;
      await tick();
      if (composerSig(input) !== before) { stamp('insert', name); return true; }
    }
    stamp('insert', 'all-failed');
    return false;
  }

  /* ---------- 复制为链接格式 ----------
   * 主人报的缺口: Discord 给贴纸【没有任何复制入口】(右键只有复制图片/
   * 复制消息链接), 想拿它的图链只能自己抓。这里给表情/贴纸补上:
   * 复制出去的就是 `[. ](URL)` —— 粘到哪都是一个点 + 图。 */
  function copyFallback(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('style', 'position:fixed;left:-9999px;top:0;opacity:0');
      document.body.appendChild(ta);
      ta.select();
      const ok = !!(document.execCommand && document.execCommand('copy'));
      ta.remove();
      return ok;
    } catch (e) { return false; }
  }
  function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text).then(() => true).catch(() => copyFallback(text));
      }
    } catch (e) {}
    return Promise.resolve(copyFallback(text));
  }

  /* ---------- 表情链接化: 两条通道, 各自干什么 ----------
   * 【通道 A · 表情栏】点**任何**自定义表情格子 (带 `data-id`) → 一律插 `[. ](图链)`
   *   + 自动收起面板；Discord 那条原生路整段不给跑。
   *   (主人 2026-11-16 重述全部要求: 「我只是让你点击表情后, 自动关闭表情栏,
   *   还要把表情换成格式链接」)
   *   【为什么不按 isLocked 分流】实页一手证据: 主人点一颗外服表情, 我们读到
   *   `data-hijack=emoji:free` (Discord 标它 isLocked=false) → 放行走原生 →
   *   当场弹「使用 Nitro 解锁所有表情符号 / 仅限 Nitro」会员弹窗。
   *   要 Nitro 的外服表情在面板里根本不标锁 —— 按锁分流必然漏, 而漏掉的恰好
   *   就是要解决的那一类。一律接手反而不需要判断得对。
   *   标准 unicode 表情没有 `data-id` → 不接手 (它们本来就能直接发)。
   * 【通道 B · 聊天里别人发的外服表情】不靠点表情栏, 直接在消息上给一个复制钮:
   *   点一下剪贴板里就是 `[. ](图链)` —— 这才是主人从始至终要的那件事。
   *   渲染成图的 (有 data-id) 与渲染成字面 `:名字:` 的 (Discord 自己解析不了,
   *   正是发不出去那一类) 都覆盖; 后者按名字从同条消息的原始 content 里找回 id
   *   (实页取证: fiber 上 f12.baseMessage.content = "<:pigpig:1507030922300620890>")。
   * 【为什么不再改输入框里的 chip】上一版把「粘贴进来的表情」也一律换成链接,
   *   结果连本来能原生发的表情都被降级 → 主人明确否掉。复制这一侧做掉之后,
   *   输入框不需要任何劫持, 少一处会误伤的机制。
   * 【格式为什么是 `[. ](URL)`】实弹 A/B: 与裸 URL 的服务端 embed 完全一致
   *   (都出 inlineMediaEmbed 96×96), 但文本只有一个点, 不刷屏。
   */

  let emoTick = 0;                             // 每两轮主循环做一次 DOM 扫描

  /* ---------- 点击接手: 表情一律换成 CDN 图链接 ----------
   * 为何不能插 :name: 或 <:name:id> —— 主人实测过:
   *   两种写法发出去服务端都不解析 (外部/动图表情需 Nitro),
   *   对方只看到字面文本。
   * 而自定义表情本质就是一张公开 CDN 图 → 插 URL, Discord 自动展开成图。
   *
   * 【锁定判定的坑】实测发现 img 的 lockedEmoji 类名【所有 57 个表情都有】,
   *   根本不能用它判断。真正的锁信号是按钮里的 emojiLockIcon 元素。
   *   实测分布: 本服静态 16 个(无锁, 原生可用) /
   *              本服动图 32 个(带锁 —— 主人说的“本服动图没解锁”) /
   *              外部服务器 9 个(在 NitroLocked 分区)。
   * 【动图判定的坑】面板里预览图用的是 .webp 静态帧,
   *   用 /\.gif/.test(img.src) 永远为 false → 动图会被当成静图插出去。
   *   正确做法: 读按钮的 data-animated 属性 (Discord 自己写的)。
   * -------------------------------------------------- */
  function emojiCdnUrl(id, animated) {
    return 'https://cdn.discordapp.com/emojis/' + id + (animated ? '.gif' : '.webp') + '?size=96';
  }
  /* 【发出去只要一个字】裸 CDN 链接 60+ 字, 消息栏里一大串噪声。
   * Discord 的 markdown 链接可以把 URL 藏到一个点后面: `[. ](url)`
   * —— 文字只占一个字, 图仍照常展开 (官方只把「尖括号 <url>」当作屏蔽预览的写法,
   * 链文字不影响 embed 抽取)。 */
  function linkText(url) {
    return '[. ](' + url + ')';
  }

  /* ---------- 接手后把表情面板关掉 (跟 Discord 原生一致) ----------
   * 原生 emoji 按钮的 onClick 最后一段是
   *   c(t, { isFinalSelection: !e.shiftKey, toggleFavorite: n })
   * —— 不按 Shift 就是「最终选择」, Discord 自己收面板。而我们在 document
   * 捕获阶段就 preventDefault + stopPropagation, 那条 handler 根本没跑,
   * 面板就赖在那儿不动 (主人报的问题)。
   *
   * 三档做法, 从最像人到最兼容:
   *   ① 给 popout 的 clickTrap 派发一套 pointer/mouse 序列 = 「点了面板外面」。
   *      2026-11 实页实测: 面板关闭, 输入框草稿 124 字符前后一字未动。
   *      派发在 trap 自己身上而不是面板里 —— 事件只向上冒泡,
   *      面板内部的 handler 收不到, 不会误触发选中/悬停。
   *   ② 再点一次表情按钮 (开关式) —— 类名被 Discord 改了也能用。
   *   ③ Escape —— 最后一道; 副作用是它还会顺手取消「回复」, 所以只当前两项都找不到。
   * Shift 按住时不关, 跟原生一样留着连续挑。 */
  function mouseSeq(el) {
    const mk = (Ctor, type, extra) => {
      if (!Ctor) return null;
      try { return new Ctor(type, Object.assign({ bubbles: true, cancelable: true, view: window, button: 0, clientX: 4, clientY: 4 }, extra || {})); }
      catch (e) { return null; }
    };
    const evs = [
      mk(window.PointerEvent, 'pointerdown', { pointerId: 1, pointerType: 'mouse' }),
      mk(window.MouseEvent, 'mousedown'),
      mk(window.PointerEvent, 'pointerup', { pointerId: 1, pointerType: 'mouse' }),
      mk(window.MouseEvent, 'mouseup'),
      mk(window.MouseEvent, 'click'),
    ];
    for (const ev of evs) { if (ev) { try { el.dispatchEvent(ev); } catch (e) {} } }
  }
  function closeExpressionPicker() {
    try {
      const trap = document.querySelector('[class*="trapClicks"], [class*="clickTrapContainer"]');
      if (trap) { mouseSeq(trap); stamp('picker', 'trap'); return; }
      const trg = document.querySelector('[aria-label*="表情符号"], [id^="emoji-button"]');
      if (trg) { try { trg.click(); } catch (e) {} stamp('picker', 'trigger'); return; }
      const a = document.activeElement || document.body;
      a.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
      stamp('picker', 'esc');
    } catch (e) { stamp('picker', 'err:' + String((e && e.message) || e).slice(0, 40)); }
  }
  /** 表情格子 → 真正带 data-id / data-animated 的那个宿主元素
   * 劫持与打标必须用同一个宿主, 否则标记写在 A 上、点击时查 B 就白写了。 */
  function emojiHost(item) {
    if (!item) return item;
    if (item.matches && item.matches('button[data-type="emoji"]')) return item;
    return (item.querySelector && item.querySelector('button[data-type="emoji"]')) || item;
  }
  /* ==== 3.7.11 原样回归的四段 (主人: 把表情栏代码回退到 3.7.11) ==== */
  function emojiLockedLive(host) {
    if (!host) return false;
    if (host.getAttribute && host.getAttribute('aria-disabled') === 'true') return true;
    if (host.querySelector && host.querySelector('[class*="emojiLockIcon"]')) return true;
    if (host.closest && host.closest('[class*="NitroLocked"]')) return true;
    const li = host.closest && host.closest('li');
    if (li && li.querySelector('[class*="emojiLockIcon"]')) return true;
    return false;
  }

  /** 把锁信号固化到 data-moe-lock 上
   * 存【当时那个表情的 id】而不是布尔: 表情面板是虚拟滚动,
   *   React 会把同一个 button 节点复用给别的表情 —— 只存 '1' 的话滚一下
   *   就会把没锁的表情也当成锁的, 于是本可原生发的表情反而被换成链接。 */
  function markEmojiLock(host) {
    if (!host || !host.getAttribute) return;
    const sig = (host.dataset && host.dataset.id) || '1';
    if (emojiLockedLive(host)) { host.setAttribute('data-moe-lock', sig); return; }
    const had = host.getAttribute('data-moe-lock');
    if (had === null) return;
    /* 还是同一个表情 → 保留标记: 信号消失只是因为下面把 aria-disabled 摘了。
     * 换了表情 (id 不同) → 节点被复用, 旧标记必须清掉。 */
    if (had !== sig) host.removeAttribute('data-moe-lock');
  }

  /** 这个表情是不是被锁 (需要我们接手)
   * 【主人报的 bug】所有「解锁了的」表情/贴纸插不出链接, 发出去对方看不到图。
   * 【实页诊断实测 2026-09】点本服动图表情 (data-animated=true, 需 Nitro):
   *     insertStamp = null   ← 我们的 insertIntoComposer 根本没跑 (它每次都会 stamp)
   *     输入框只多了 12 个字符 ← CDN 链接 60+ 字符, 那是 Discord 自己插的 :name:
   *     ariaDisabled = null  ← 锁信号不在了
   *   → emojiLocked() 返回 false, 我们根本没接手, 文本形式服务端不解析。
   * 【自己担的锅】unlockEmoji() 每 1.2s + 每次 DOM 变动都跑
   *   removeAttribute('aria-disabled') —— 而 aria-disabled 正是这里最主要的锁信号。
   *   面板一渲染它就被我们自己擦掉, 等主人点下去时已无从判断。
   *   (剩下两条: 按钮内 emojiLockIcon —— 实测 hasLockIcon=false;
   *    NitroLocked 分区 —— 本服表情不在里面。)
   * 【修法】固化在前、擦除在后: 先把锁信号连同表情 id 写进 data-moe-lock,
   *   再摘 aria-disabled。判定时优先读这个标记, 读不到才看实时信号。
   *   同时给诊断加了 data-hijack (take/free/no-id/lottie), 下次实页一眼就能看出
   *   到底有没有接管, 不用再从 insertStamp 是空倒推。 */
  function emojiLocked(host) {
    if (!host) return false;
    const mark = host.getAttribute && host.getAttribute('data-moe-lock');
    if (mark !== null && mark !== undefined) {
      const sig = (host.dataset && host.dataset.id) || '1';
      if (mark === sig) return true;
    }
    return emojiLockedLive(host);
  }
  function hijackEmojiClicks() {
    try {
      document.addEventListener('click', (e) => {
        try {
          const t = e.target;
          if (!t || !t.closest) return;
          if (t.closest('.moe-copy')) return;              // 复制钮自己的事, 不在这拦
          /* 【贴纸格 · 与表情完全同一套路】主人 2026-11-16:
           *   「像表情一样, 去除那个复制链接的按钮, 点击就直接发送到输入框里」
           * → 点格子 = preventDefault+stopPropagation (原生整段不跑, 不会弹会员框)
           *   + 插 [. ](贴纸图链) + 自动收面板 (Shift = 留着连续挑)。 */
          const st = t.closest('[data-type="sticker"], [class*="sticker_"][data-id]');
          if (st && st.dataset && st.dataset.id) {
            /* 【3.7.11 原样回归】贴纸判锁以 Discord 自己的 stickerUnsendable 为主
             * (带 grayscale 滤镜的那个类), 能发就交回原生 —— 不再自创判据。 */
            const snode = st.querySelector('[class*="stickerNode"]') || st.closest('[class*="stickerNode"]');
            const unsendable = !!(snode && /stickerUnsendable/.test(snode.getAttribute('class') || ''));
            if (!unsendable) { stamp('hijack', 'sticker:free'); }
            else {
              const sent = stickerEntity(st);
              const fmt = st.dataset.formatType || (sent && sent.format_type) || 1;
              const surl = stickerCdnUrl(st.dataset.id, fmt);
              if (!surl) { stamp('hijack', 'sticker:lottie'); return; }   // Lottie 链化没意义 → 交回 Discord
              e.preventDefault();
              e.stopPropagation();
              stamp('hijack', 'sticker:take:' + fmt);
              insertIntoComposer(linkText(surl) + ' ').catch(() => {});
              if (!e.shiftKey) closeExpressionPicker();
            }
            return;
          }
          const item = t.closest('button[data-type="emoji"], [class*="emojiItem"], li[role="gridcell"]');
          if (!item) return;
          const host = emojiHost(item);
          const id = host.dataset ? host.dataset.id : '';
          if (!id) { stamp('hijack', 'emoji:no-id'); return; }                 // 拿不到 id 就不插, 宁可不做
          /* 【3.7.11 原样】能用的 (没锁) 交回 Discord 原生: 原生插 <:名字:id>
           * 芯片、原生收面板。锁住的 (要 Nitro/外服) 才接手转链。 */
          if (!emojiLocked(host)) { stamp('hijack', 'emoji:free'); return; }
          const animated = host.getAttribute('data-animated') === 'true';
          e.preventDefault();
          e.stopPropagation();
          stamp('hijack', 'emoji:take' + (animated ? ':gif' : ''));
          insertIntoComposer(linkText(emojiCdnUrl(id, animated)) + ' ').catch(() => {});   // 不弹 toast (主人要求)
          if (!e.shiftKey) closeExpressionPicker();   // Shift 连着挑 → 留着面板
        } catch (err) {
          /* 绝不能让异常打断 Discord —— 但必须留痕: 这一层静默吞掉过
           * 「声明被误删」的 ReferenceError, 17 条用例齐红且日志一条没有。 */
          stamp('hijack', 'throw:' + String((err && err.message) || err).slice(0, 36));
        }
      }, true);
    } catch (e) {}
  }
  /* ---------- 贴纸解锁 ----------
   * 贴纸与表情同理: 本质就是一张公开 CDN 图,
   *   media.discordapp.net/stickers/<id>.<ext> 无需凭证就能拿 (实测 206 OK)。
   *   而 cdn.discordapp.com/stickers/ 会被 CORS 卡 → 必须用 media 域。
   * 格式编号 (Discord 的 format_type, DOM 上是 data-format-type):
   *   1=PNG  2=APNG  3=Lottie(JSON 动画)  4=GIF
   *   Lottie 发链接没意义 (对方看到的是 JSON), 实测拿 .json 也直接 400 → 不拦。
   * 现行规则 (v3.7.17 起): 与表情同一套路 —— 面板里的贴纸格【一律接手】。
   * 【为什么不能只拦「外服」】上一版靠 fiber 里的 guild_id 判归属, 结果要会员的
   *   贴纸被放行走原生 → 弹「仅限 Nitro」会员框 (与表情同一事故, 见
   *   「😀 表情: 一律接手」一节)。原生路整段拦死才不需要判得对。
   * 【只接面板里的格子】聊天里已发出的贴纸也带 data-type="sticker", 但点它是看大图
   *   → 必须交回原生, 所以用 inExpressionPanel() 先确认在面板里。
   * -------------------------------------------------- */
  const STICKER_EXT = { 1: 'png', 2: 'png', 4: 'gif' };   // 3=Lottie 故意不列
  function stickerCdnUrl(id, fmt) {
    const ext = STICKER_EXT[+fmt];
    if (!ext) return null;
    return 'https://media.discordapp.net/stickers/' + id + '.' + ext + '?size=160';
  }
  /* ══════════════ 贴纸/表情的【复制为链接】钮 ══════════════
   * 主人报的缺口: Discord 对贴纸【没有任何复制入口】—— 右键只有「复制图片」
   * 「复制消息链接」, 想拿它的图链只能自己 F12 抓。
   * 而贴纸本质就是 media.discordapp.net 上一张公开图 (实测 206 OK、无需凭证),
   * 表情同理在 cdn.discordapp.com/emojis/。补一个钮, 复制出去直接就是
   * `[. ](URL)` —— 粘到哪都是一个点 + 图。
   * 【事件顺序很关键】我们的接手监听在 document 捕获阶段 (最早), 而
   *   stopPropagation 在捕获阶段一叫, 事件就到不了钮 (target) ——
   *   所以两个接手监听开头都先 `if (t.closest('.moe-copy')) return;`,
   *   让钮自己的 click 里 stop (那才是正确的位置)。 */
  const COPY_CSS =
    '.moe-copy{position:absolute;left:2px;top:2px;z-index:20;min-width:16px;height:16px;' +
    'padding:0 3px;border:0;border-radius:3px;background:rgba(0,0,0,.72);color:#fff;' +
    'font:10px system-ui,sans-serif;line-height:16px;cursor:pointer;opacity:0;pointer-events:none}' +
    /* 【不挡图】默认完全不浮现, 悬停到格子/贴纸才出来 —— 主人要求「不要挡住表情贴纸」 */
    /* 【宿主自己带标记 —— 别猜 Discord 的类名】上一版只写了 button[data-type=emoji]
     * 与 sticker 两种宿主, 而消息里表情的宿主是 span.emojiContainer_*, 消息里贴纸的
     * 宿主是 messageContent_* —— 两条都不匹配 → 钮挂上了却【永远不浮现】(主人截图
     * 问「这两个外服表情你还没做?」就是这个)。现在由 ensureCopyButton 自己加类。 */
    '.moe-copy-host:hover>.moe-copy,.moe-copy-host:hover .moe-copy,' +
    'button[data-type="emoji"]:hover>.moe-copy,[data-type="sticker"]:hover>.moe-copy,' +
    '[class*="sticker"]:hover .moe-copy{opacity:1;pointer-events:auto}' +
    '.moe-copy:hover{background:#1e6fd9;opacity:1;pointer-events:auto}' +
    '.moe-copy[data-moe-copy="done"]{background:rgba(35,165,90,.92);opacity:1}';
  function ensureCopyStyle() {
    try {
      if (document.getElementById('moe-copy-css')) return;
      const st = document.createElement('style');
      st.id = 'moe-copy-css';
      st.textContent = COPY_CSS;
      (document.head || document.documentElement).appendChild(st);
    } catch (e) {}
  }
  function ensureCopyButton(host, url, fromFib) {
    if (!host || !url || host.querySelector(':scope > .moe-copy')) return;
    try {
      const cs = window.getComputedStyle ? getComputedStyle(host) : null;
      if (!cs || cs.position === 'static') host.style.position = 'relative';
      try { host.classList.add('moe-copy-host'); } catch (e) {}   // 浮现规则认这个, 不认 Discord 的类名
      const b = document.createElement('button');
      b.className = 'moe-copy';
      b.type = 'button';
      b.textContent = '🔗';
      b.title = '复制为 [. ](链接) 格式';
      b.setAttribute('data-moe-url', url);
      if (fromFib) b.setAttribute('data-moe-src', 'fib');
      b.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();                 // 不让 Discord 与我们的接手看见
        copyText(linkText(url)).then((ok) => {
          b.textContent = ok ? '✓' : '✗';
          if (ok) b.setAttribute('data-moe-copy', 'done');
          stamp('copy', ok ? 'ok' : 'fail');
          setTimeout(() => { try { b.textContent = '🔗'; b.removeAttribute('data-moe-copy'); } catch (e) {} }, 900);
        });
      });
      host.appendChild(b);
    } catch (e) {}
  }
  /** 从元素往上挖它所在消息的原始 content (fiber 上 baseMessage.content 等)。
   * 【动图判定的权威源】Discord 渲染出来的 img.src 不可信: 主人关了动画播放时
   * 动图被渲染成 .webp 静帧, 按 src 判就会把动图复制成静态图 ——
   * 2026-11-16 主人实测: 复制动图拿到 webp 而不是 gif。原始 content 里
   * `<a:名字:id>` 的 a: 才是铁证。 */
  /** 【主世界代挖】隔离世界看不见 __reactFiber$ (Chrome 独立 DOM wrapper) ——
   * 实锢 2026-11-16: 本函数曾在隔离世界永远返回 null, 动图全被复制成 webp。
   * 现在打标记发给 hook.js (MAIN world) 挖, 同步等回包。 */
  const fibWaiters = new Map();
  let fibSeq = 0;
  window.addEventListener('message', (e) => {
    try {
      if (!e.data || e.data.__moe !== 1 || typeof e.data.moeFibRes !== 'number') return;
      const w = fibWaiters.get(e.data.moeFibRes);
      if (w) { fibWaiters.delete(e.data.moeFibRes); clearTimeout(w.timer); w.resolve(e.data.content || null); }
    } catch (err) {}
  });
  function rawContentOf(el) {
    return new Promise((resolve) => {
      try {
        const seq = ++fibSeq;
        const timer = setTimeout(() => { fibWaiters.delete(seq); resolve(null); }, 600);
        fibWaiters.set(seq, { resolve, timer });
        el.setAttribute('data-moe-fibq', String(seq));
        window.postMessage({ __moe: 1, moeFibReq: seq }, '*');
      } catch (e) { resolve(null); }
    });
  }
  /** 字面 `:名字:` 的 span → 从同条消息的原始 content 里找回 <a?:名字:id>
   * (同步版: 给仿真台/诊断用; 线上异步版见 rawEmojiTokenAsync) */
  function rawEmojiToken(span, name) {
    // 同步旧实现保留给非扩展分支 (无 hook 通道时不至于全砸):
    try {
      const fk = Object.keys(span).find((k) => k.indexOf('__reactFiber$') === 0);
      if (!fk) return null;
      let f = span[fk];
      const re2 = new RegExp('<a?:' + name + ':([0-9]{15,25})>');
      for (let i = 0; i < 20 && f; i++) {
        const bag = f.memoizedProps;
        if (bag && typeof bag === 'object') {
          const c = typeof bag.content === 'string' ? bag.content : null;
          if (c && re2.test(c)) return { id: re2.exec(c)[1], animated: c.indexOf('<a:' + name + ':') >= 0 };
        }
        f = f.return;
      }
    } catch (e) {}
    return null;
  }

  function addCopyButtons() {
    ensureCopyStyle();
    try {
      /* 【表情栏与贴纸栏都不放复制钮 —— 主人两轮分别点名: 「那个表情栏的链接复制是何意味?
       * 给我去掉」+「像表情一样, 去除那个复制链接的按钮, 点击就直接发送到输入框里」】
       * 面板格子的职责只剩一件事: 点了就把 [. ](图链) 插进输入框并收面板。
       * 聊天里已发出的表情/贴纸仍然有钮 (③④⑤) —— 那才是「复制别人的外服表情/贴纸」。 */
      /* ③ 消息里已经发出来的表情与贴纸 —— 别人发的外服表情也能一键拿链
       * (主人: 「在聊天中直接复制外服表情」就该直接是链接格式)
       * 【动图看原始 content, 不看渲染出来的 src】主人 2026-11-16 实测: 关了动画播放时
       * 动图被 Discord 渲染成 .webp 静帧, 按 src 判就把动图复制成静态图
       * (拿到 webp 而不是 gif)。原始 content 的 <a:名字:id> 才是铁证;
       * fiber 里找不到 content 时才退回 src 判定 (聊胜于无)。 */
      const emojis3 = document.querySelectorAll('[class*="messageContent_"] img[data-type="emoji"][data-id]');
      for (const im of emojis3) {
        const host = im.parentElement;
        if (!host || !host.appendChild) continue;
        /* 防重入: 用【带标记的钮】判定 —— 钮一旦用主世界 content 算过就不再重算;
         * 但旧版(或 fallback)挂的 webp 钮没带标记, 下一轮还要纠偏成 gif。 */
        const old3 = host.querySelector(':scope > .moe-copy');
        if (old3 && old3.getAttribute('data-moe-src') === 'fib') continue;
        const id3 = im.dataset.id;
        const fallback = () => { try { ensureCopyButton(host, emojiCdnUrl(id3, /\.gif([?#]|$)/i.test(String(im.src)))); } catch (e) {} };
        rawContentOf(im).then((c3) => {
          const animated = c3 ? new RegExp('<a:[a-zA-Z0-9_]+:' + id3 + '>').test(c3) : /\.gif([?#]|$)/i.test(String(im.src));
          try { ensureCopyButton(host, emojiCdnUrl(id3, animated), !!c3); } catch (e) { fallback(); }
        }).catch(fallback);
      }
      /* ④ 渲染成字面 `:名字:` 的外服表情 —— Discord 自己解析不了它, 正是「发不出去」
       * 那一类。它不给 data-id, 但同条消息的原始 content 里有完整 token:
       * 实页取证 fiber 上 `baseMessage.content` = "<:pigpig:1507030922300620890>"
       * → 按名字找回 id 与是否动图; 找不回就什么都不做 (不猜)。 */
      for (const box of document.querySelectorAll('[class*="messageContent_"]')) {
        for (const sp of box.children) {
          if (!sp || sp.tagName !== 'SPAN') continue;
          if (sp.querySelector('img')) continue;
          const m = /^:([a-zA-Z0-9_]{2,64}):$/.exec(String(sp.textContent || '').trim());
          if (!m) continue;
          if (sp.querySelector(':scope > .moe-copy')) continue;
          /* 主世界异步挖 (隔离世界看不见 fiber); 等不到就什么都不做 (不猜) */
          const seqQ = ++fibSeq;
          sp.setAttribute('data-moe-fibq', String(seqQ));
          const pQ = new Promise((resolve) => {
            const timer = setTimeout(() => { fibWaiters.delete(seqQ); resolve(null); }, 600);
            fibWaiters.set(seqQ, { resolve, timer });
            window.postMessage({ __moe: 1, moeFibReq: seqQ }, '*');
          });
          pQ.then((c4) => {
            if (!c4) return;
            const reQ = new RegExp('<a?:' + m[1] + ':([0-9]{15,25})>').exec(c4);
            if (reQ) ensureCopyButton(sp, emojiCdnUrl(reQ[1], c4.indexOf('<a:' + m[1] + ':') >= 0));
          }).catch(() => {});
        }
      }
      /* ⑤ 消息里已经发出来的贴纸 —— 这是「复制别人的贴纸」那条路, 保留 */
      for (const im of document.querySelectorAll('img[src*="/stickers/"]')) {
        const host = im.closest('[class*="messageContent_"], [class*="imageWrapper"], [class*="attachment"], [class*="embed"]') || im.parentElement;
        if (!host || !host.appendChild) continue;
        let url = String(im.src).replace(/([?&])size=\d+/, '$1size=160');
        if (url.indexOf('size=') < 0) url += (url.indexOf('?') >= 0 ? '&' : '?') + 'size=160';
        ensureCopyButton(host, url);
      }
    } catch (e) {}
  }

  /** 从 React fiber 读贴纸实体 (DOM 上拿不到 guild_id) */
  function stickerEntity(el) {
    try {
      const fk = Object.keys(el).find((k) => k.indexOf('__reactFiber$') === 0);
      if (!fk) return null;
      let f = el[fk];
      const walk = (o, d) => {
        if (!o || d > 4 || typeof o !== 'object') return null;
        if (('format_type' in o) && ('id' in o)) return o;
        for (const k of Object.keys(o)) { const r = walk(o[k], d + 1); if (r) return r; }
        return null;
      };
      for (let i = 0; i < 10 && f; i++) { const e = walk(f.memoizedProps, 0); if (e) return e; f = f.return; }
    } catch (e) {}
    return null;
  }

  function watchEmoji() {
    try { unlockEmoji(); hijackEmojiClicks(); } catch (e) {}
    /* 【贴纸不再接手点击】2026-11-16 主人拍板:「点贴纸直接输进输入框」取消掉,
     * 只保留左侧复制钮 —— 能发的交回 Discord 原生发贴纸。 */
    const mo = new MutationObserver(() => { try { unlockEmoji(); } catch (e) {} });
    mo.observe(document.documentElement || document.body, { childList: true, subtree: true });
    setInterval(() => { try { unlockEmoji(); } catch (e) {} }, 1200);
  }

  /* ---------- 启动 & 调度 ----------
   * 为何不只靠定时轮询: 1.2s 一轮 → 新图最差要等 1.2s 才开始解码,
   *   加上下载+解码, 人眼就是「没自动」。
   * 改成 MutationObserver 即时触发 + 定时轮询兜底(处理重渲染/满屏情况)。
   * -------------------------------------------------- */
  let cfgSigPrev = null;
  async function syncCfg() {
    const next = await storageGet();
    const sig = [next.salt || '', next.tile || 0, next.previewDenoise !== false ? 1 : 0, next.losslessExact !== false ? 1 : 0].join('|');
    const changed = cfgSigPrev !== null && cfgSigPrev !== sig;
    cfgSigPrev = sig;
    Object.assign(cfg, next);
    if (changed) {
      /* salt/tile/降噪 改了 → 预筛/标记/精确缓存全部作废, 让页面图重新走两档 (不撤已上屏的 objectURL) */
      prefilterCache.clear(); markerCache.clear(); cache.clear(); fullBytes.clear(); failCount.clear(); moeKnown.clear();
      try { document.querySelectorAll('img[data-moe-scan]').forEach((i) => { if (i.dataset.moeScan !== 'decoded') { delete i.dataset.moeScan; delete i.dataset.moeScanSrc; } }); } catch (e) {}
      try { scanImages(); } catch (e) {}
    }
    stamp('cfg', 'en=' + cfg.enabled + ' auto=' + cfg.autoDecode + ' badge=' + cfg.badge + ' 还原=' + (cfg.previewDecode !== false ? 'on' : 'off') + ' T=' + (cfg.tile || 'auto') + ' salt=' + (cfg.salt ? 'yes' : 'no'));
    window.postMessage({ __moe: 1, cfg: { enabled: cfg.enabled, tile: cfg.tile, salt: cfg.salt, maxDim: cfg.maxDim, skipAnimated: cfg.skipAnimated, nsfwOnly: cfg.nsfwOnly, nsfwThreshold: cfg.nsfwThreshold, reviewMode: cfg.reviewMode } }, '*');
  }
  function loop() {
    try {
      detectMyId(); scanImages();
      const swept = sweepDecodeBadges();   // 频道静止时也要把超 30s 的「解码中」翻成「解码失败」
      if (domDirty || swept) { retagAll(); domDirty = false; }
      badgeComposerPreviews();
      /* 名单不需要每轮都重扫 (80 条消息的 DOM), 2.4s 一次就够;
       * chip 转换很轻 (输入拢一共几张), 每轮都跑。 */
      emoTick = (emoTick + 1) % 2;
      if (emoTick === 0) addCopyButtons();              // 复制钮不必每轮重扫 DOM
    } catch (e) { stamp('err', 'loop:' + e.message); }
    setTimeout(loop, 2400);   // 1.2s → 2.4s: 新图入场有 MutationObserver 即时兜, 轮询只扫漏
  }

  /** 新图入场就立即扫 (不等下一轮轮询) — 合并触发避免拖动时抖 */
  let domDirty = true;    // MutationObserver 置位: 有变化才重打标, 省一半 DOM 活
  let watchTimer = 0;
  function watchImages() {
    const kick = () => {
      domDirty = true;
      if (watchTimer) return;
      watchTimer = setTimeout(() => {
        watchTimer = 0;
        try { scanImages(); retagSoon(); badgeComposerPreviews(); } catch (e) {}
      }, 120);
    };
    try {
      const mo = new MutationObserver((recs) => {
        /* 【同步抢先】先在本回调里直接把已知的图置换掉 —— 不等 120ms 去抖。
         * 不这么做的后果: 点开大图时那张混淆图已经渲染一帧,
         *   主人会看到“先变成混淆图, 然后再解码”的闪动。 */
        let sawImg = false;
        for (const r of recs) {
          if (r.type === 'attributes' && r.target && r.target.tagName === 'IMG') {
            sawImg = true;
            try { swapIfKnown(r.target); } catch (e) {}
            continue;
          }
          for (const n of r.addedNodes || []) {
            if (n.nodeType !== 1) continue;
            if (n.tagName === 'IMG') { sawImg = true; try { swapIfKnown(n); } catch (e) {} }
            else if (n.querySelector && n.querySelector('img')) {
              sawImg = true;
              try { n.querySelectorAll('img').forEach((im) => swapIfKnown(im)); } catch (e) {}
            }
          }
        }
        if (sawImg) kick();
      });
      mo.observe(document.documentElement || document.body, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'srcset'],
      });
    } catch (e) { stamp('err', 'watch:' + e.message); }
    // 图片惰加载/滚动加载时 currentSrc 才落定 → 滚动也踢一下
    try {
      window.addEventListener('scroll', kick, { passive: true, capture: true });
      document.addEventListener('load', (e) => { if (e.target && e.target.tagName === 'IMG') kick(); }, true);
      // 窗口缩放 / 侧边栏开合 → 图片重排, 标签坐标要重算
      window.addEventListener('resize', () => { retagSoon(); }, { passive: true });
    } catch (e) {}
  }
  /* ---------- 新 emoji 字体兜底 (安卓/GeckoView 专用) ----------
   * 旧安卓的系统 emoji 字体缺 2021 年后的码点 (🪪🫠🧬…) → 显示成「口」。
   * 打包 Twemoji Mozilla (Firefox 自带的 emoji 兜底字体) 进扩展,
   * 重定义 Discord 的 :root 字体变量把 MoeEmoji prepend 进去;
   * @font-face 用 unicode-range 限定 emoji 区段 → 普通文本零影响,
   * 等宽代码块也不串 (变量层面注入, 不盖任何元素的 font-family)。
   * 只在 GeckoView 上注入: 桌面系统 emoji 完整, 不抢原生观感。 */
  function injectEmojiFont() {
    try {
      /* 【字体选型】Noto Color Emoji COLRv1 v2.051 (2025-08), 覆盖 Unicode 15/16;
       * 旧的 Twemoji Mozilla v0.7.0 (2022-10) 只到 Unicode 14 —— 这就是新 emoji
       * (🩷🫨🩵🪿🫸…) 在输入框里显示成灰块的根因。
       * 【必须 COLR/COLRv1, 不能用 CBDT 位图版】实测 @font-face 加载 CBDT
       * (NotoColorEmoji.ttf) 完全失效: emoji 全部回退成灰块 —— Twemoji Mozilla
       * (COLR) 却能正常加载。Gecko 不接受网页字体里的 CBDT, 换 COLRv1 立刻好。 */
      const url = chrome.runtime.getURL('fonts/NotoColorEmoji-COLRv1.ttf');
      const RANGE = 'U+1F000-1FAFF,U+2600-27BF,U+2B00-2BFF,U+2190-21FF,U+2300-23FF,U+FE0F,U+200D';
      /* 【数学花体字母】Discord 里满屏的 𝑩𝑶𝑻 / 𝑨𝒂𝒂𝒍𝒊𝒄𝒆 (U+1D400-1D7FF) 不是 emoji,
       * 是 Unicode 数学字母数字符号。安卓系统字体（尤其模拟器）常缺这些字形 → 灰块。
       * 用 Noto Sans Math 补上（单色文本字体, 跟着文字颜色走）。 */
      const mathUrl = chrome.runtime.getURL('fonts/NotoSansMath-Regular.ttf');
      const MATH_RANGE = 'U+1D400-1D7FF,U+2100-214F,U+2200-22FF,U+2A00-2AFF';
      /* 【必须用 <style> 里的 @font-face, 不能用 FontFace API】
       * 实测: 内容脚本里 document.fonts.add(new FontFace(...)) 注册的字体不会生效
       * (内容脚本有 Xray 隔离, 构造出来的 FontFace 绑在错误的 realm 上) ——
       * emoji 会直接回退到系统字体, 新 emoji 又变灰块。 */
      const st = document.createElement('style');
      st.id = 'moe-emoji-font';
      const tail = "'gg sans','Noto Sans','Helvetica Neue',Helvetica,Arial,sans-serif";
      const mono = "'gg mono','Source Code Pro',Consolas,'Andale Mono',Menlo,monospace";
      st.textContent =
        "@font-face{font-family:'MoeEmoji';src:url('" + url + "');unicode-range:" + RANGE + ';}' +
        "@font-face{font-family:'MoeMath';src:url('" + mathUrl + "');unicode-range:" + MATH_RANGE + ';}' +
        ':root{' +
        "--font-primary:'MoeEmoji','MoeMath'," + tail + ' !important;' +
        "--font-display:'MoeEmoji','MoeMath'," + tail + ' !important;' +
        "--font-headline:'MoeEmoji','MoeMath'," + tail + ' !important;' +
        "--font-monospace:'MoeEmoji','MoeMath'," + mono + ' !important;' +
        "--font-code:'MoeEmoji','MoeMath'," + mono + ' !important;}';
      (document.head || document.documentElement).appendChild(st);
      stamp('emoji-font', 'injected');
    } catch (e) { stamp('err', 'font:' + e.message); }
  }

  /* ---------- 触屏长按解码 (安卓/GeckoView 没有右键菜单) ----------
   * 长按附件图 550ms → 直接弹解码窗 (与右键菜单同一条 decodeUrlModal 路)。
   * 桌面上没有 touch 事件, 这段天然不生效; 触屏笔记本上算多个入口, 无害。 */
  function watchLongPress() {
    let lp = null;
    const cancel = () => { if (lp && !lp.fired) { clearTimeout(lp.t); lp = null; } };
    try {
      document.addEventListener('touchstart', (e) => {
        try {
          const img = e.target && e.target.closest ? e.target.closest('img[src]') : null;
          if (!img) { lp = null; return; }
          let raw = img.currentSrc || img.src || '';
          if (!raw || /^(blob:|data:)/.test(raw)) raw = origUrlFor(img) || img.dataset.moeOrig || '';   // 2026+ blob: 渲染 (扫过清理后靠 dataset 回落)
          if (!raw || !isAttachment(raw)) { lp = null; return; }
          cancel();
          lp = { fired: false, t: setTimeout(() => { lp.fired = true; decodeUrlModal(raw); }, 550) };
        } catch (err) {}
      }, { passive: true, capture: true });
      document.addEventListener('touchmove', cancel, { passive: true, capture: true });
      document.addEventListener('touchend', cancel, { passive: true, capture: true });
      document.addEventListener('touchcancel', cancel, { passive: true, capture: true });
      /* 长按已触发解码窗 → 吞掉随后的 contextmenu, 免得安卓再弹系统长按菜单 */
      document.addEventListener('contextmenu', (e) => {
        if (lp && lp.fired) { e.preventDefault(); e.stopPropagation(); lp = null; }
      }, true);
    } catch (e) {}
  }

  /* 【粘贴不走扩展】GeckoView 155 的 native messaging 整条是断的
   * (内容脚本 connectNative 被拒 + 后台方向也炸 NativeManifests)。
   * 安卓粘贴由 App 侧 SessionTextInput.commitText 直接完成 (IME 同机制)。 */

  /* GeckoView (安卓壳) 才注入 emoji 兜底字体 —— 判定只能问后台 (内容脚本看不到 contextMenus) */
  if (EXT) {
    try {
      chrome.runtime.sendMessage({ action: 'platform-probe' }, (r) => { if (r && r.geckoView) injectEmojiFont(); });
    } catch (e) {}
  }

  syncCfg().then(() => {
    fetchMyId();
    watchReports();
    watchEmoji();
    watchImages();
    watchLongPress();
    loop();
  }).catch((e) => { stamp('err', 'boot:' + e.message); watchImages(); watchLongPress(); loop(); });
})();