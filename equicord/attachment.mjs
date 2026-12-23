import { maxBytes, maxCarrierPixels } from './media.mjs';
import core from './engine.mjs';

// Discord 把链接抓成嵌入图后，图片地址是 images-ext-N.discordapp.net/external/<sig>/https/<目标>。
// 先还原成目标 URL（支持 ':' '/' '?' '&' 被百分号编码的写法）。
export function canonicalEmbeddedUrl(input) {
    let s = String(input || '').trim();
    for (let depth = 0; depth < 4; depth++) {
        let url; try { url = new URL(s); } catch { break; }
        if (!/^images-ext-\d+\.discordapp\.net$/i.test(url.hostname)) break;
        const m = url.pathname.match(/^\/external\/[^/]+\/(.+)$/i); if (!m) break;
        let decoded; try { decoded = decodeURIComponent(m[1]); } catch { decoded = m[1]; }
        const sm = decoded.match(/^(?:\?([^/]*))?\/?(https?)(?::\/+|\/+)(.*)$/i); if (!sm || !sm[3]) break;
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

/** 外站链接图的 images-ext 代理地址 → 去掉缩放参数的代理原图 URL。 */
function proxyOriginalUrl(input) {
    try {
        const raw = new URL(String(input || '').trim());
        if (!/^images-ext-\d+\.discordapp\.net$/i.test(raw.hostname)) return null;
        const target = new URL(canonicalEmbeddedUrl(input));
        if (/(^|\.)discordapp\.(com|net)$/i.test(target.hostname)) return null;
        raw.search = '';
        return raw;
    } catch { return null; }
}

export function sameTarget(candidate, targetUrl) {
    try {
        const raw = new URL(candidate);
        if (raw.hostname === targetUrl.hostname && raw.pathname === targetUrl.pathname) return true;
        const c1 = new URL(canonicalEmbeddedUrl(candidate));
        const c2 = new URL(canonicalEmbeddedUrl(targetUrl.href));
        return c1.hostname === c2.hostname && c1.pathname === c2.pathname;
    } catch { return false; }
}

// Only consider the original of an attachment the host gave this specific message.
export function attachmentSource(a, channel) {
    if (!a || a.spoiler || a.flags || /^SPOILER_/i.test(a.filename || '')) return null;
    const extProxy = proxyOriginalUrl(a.url);
    if (extProxy) return extProxy;
    if (!/^\d+$/.test(a.id) || !/^\d+$/.test(channel) || !/\.png$/i.test(a.filename || '') || !(a.size > 0)) return null;
    try {
        const u = new URL(canonicalEmbeddedUrl(a.url));
        if (u.origin !== 'https://cdn.discordapp.com' || u.username || u.password || !u.pathname.startsWith(`/attachments/${channel}/${a.id}/`) || u.pathname.split('/').length !== 5) return null;
        return u;
    } catch { return null; }
}

/** 嵌入图 (message.embeds[].image/thumbnail) 若指向本会话的 MoeGuard 附件或外站链接图，合成附件记录。 */
function embedAttachment(embed, channel, seen) {
    if (!embed || !/^\d+$/.test(channel)) return null;
    for (const media of [embed.image, embed.thumbnail, embed.video]) {
        if (!media) continue;
        const raw = media.url || media.proxy_url || '';
        const extProxy = proxyOriginalUrl(raw);
        if (extProxy) {
            const target = new URL(canonicalEmbeddedUrl(raw));
            const base = decodeURIComponent(target.pathname.split('/').filter(Boolean).pop() || '');
            if (!base) continue;
            const filename = /\.png$/i.test(base) ? base : base + '.png';
            const id = 'ext:' + target.hostname + target.pathname;
            if (seen.has(id)) continue;
            seen.add(id);
            return { id, filename, size: 1, width: media.width, height: media.height, url: extProxy.href, ext: true };
        }
        let u; try { u = new URL(canonicalEmbeddedUrl(raw)); } catch { continue; }
        if (u.origin !== 'https://cdn.discordapp.com' || u.username || u.password) continue;
        const parts = u.pathname.split('/');
        if (parts.length !== 5 || parts[1] !== 'attachments' || parts[2] !== channel) continue;
        const id = parts[3], filename = decodeURIComponent(parts[4] || '');
        if (!/^\d+$/.test(id) || !/\.png$/i.test(filename) || /^SPOILER_/i.test(filename)) continue;
        if (seen.has(id) || seen.has(u.pathname)) continue;
        seen.add(id); seen.add(u.pathname);
        return { id, filename, size: 1, width: media.width, height: media.height, url: u.href };
    }
    return null;
}

/** 消息里需要处理的附件：原生 attachments + 链接嵌入图。 */
export function messageAttachments(message) {
    const channel = String(message?.channel_id || '');
    const out = [];
    const seen = new Set();
    for (const a of message?.attachments || []) {
        const src = attachmentSource(a, channel);
        if (!src) continue;
        if (seen.has(a.id)) continue;
        const p = src.pathname;
        if (p && seen.has(p)) continue;
        seen.add(a.id); if (p) seen.add(p); out.push(a);
    }
    for (const e of message?.embeds || []) {
        const a = embedAttachment(e, channel, seen);
        if (a) out.push(a);
    }
    return out;
}


const ordinary = new Set();
const marked = new Set();
export const isOrdinary = url => ordinary.has(url.pathname);
export const isMarked = url => marked.has(url.pathname);

function remember(set, path) {
    if (set.has(path)) return;
    if (set.size >= 1024) set.delete(set.values().next().value);
    set.add(path);
}

function classify(url, header) {
    if (!core.isPng(header)) throw Error('未读到 PNG 原文件');
    if (core.pngMarkerPayload(header)) {
        remember(marked, url.pathname);
        return true;
    }
    if (header.length < 128 && (header.length < 45 ||
        new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(header.length - 8) !== 0x49454e44))
        throw Error('PNG 文件头不完整');
    remember(ordinary, url.pathname);
    return false;
}

const policy = { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' };

// Manual mode checks only a hovered file's header. It never restores pixels on hover.
export async function probeHeader(url, signal) {
    const response = await fetch(url.href, { ...policy, signal, headers: { Range: 'bytes=0-127' } });
    if (!response.ok || !response.body) throw Error('无法检查图片');
    const reader = response.body.getReader();
    const head = new Uint8Array(128);
    let size = 0;
    try {
        while (size < head.length) {
            const { value, done } = await reader.read();
            if (done) break;
            const part = value.subarray(0, head.length - size);
            head.set(part, size);
            size += part.length;
        }
        signal.throwIfAborted();
        return classify(url, head.subarray(0, size));
    } finally { void reader.cancel().catch(() => {}); }
}

export function manualOnly({size, width, height}) {
    return size > maxBytes || width > 65535 || height > 65535 || width * height > maxCarrierPixels;
}

export function autoPriority(a, url) {
    if (manualOnly(a)) return 0;
    if (ordinary.has(url.pathname)) return 0;
    if (isMarked(url)) return 3;
    if (!a.width || !a.height) return 1;
    const w = a.width - core.V3_FRAME * 2, h = a.height - core.V3_FRAME * 2;
    if (w < 1 || h < 1 || ((w % 2 || h % 2) && Math.max(w, h) > 1)) return 0;
    const tile = core.v3TileSize(w, h);
    return (w % tile === 0 && h % tile === 0) ? 2 : 1;
}

const bodies = new Map();
let downloading = 0;
function takeBody(job) {
    if (downloading < 2) { downloading++; return Promise.resolve(); }
    const { signal } = job.controller;
    return new Promise((resolve, reject) => {
        const cancel = () => { bodies.delete(job); reject(signal.reason); };
        signal.addEventListener('abort', cancel, { once: true });
        bodies.set(job, () => {
            signal.removeEventListener('abort', cancel);
            resolve();
        });
    });
}
function releaseBody() {
    if (!bodies.size) { downloading--; return; }
    const next = [...bodies.keys()].find(job => job.urgent) || bodies.keys().next().value;
    const run = bodies.get(next);
    bodies.delete(next);
    run();
}

async function decodeAttachment(job, url, salt, signal, onMarker, automatic) {
    if (automatic && ordinary.has(url.pathname)) return null;
    const response = await fetch(url.href, { ...policy, signal });
    if (!response.ok || !response.body) throw Error(`读取失败 HTTP ${response.status}`);
    const reader = response.body.getReader();
    const chunks = [];
    const head = new Uint8Array(128);
    let size = 0, ended = false;
    async function read() {
        const { value, done } = await reader.read();
        signal.throwIfAborted();
        if (done) { ended = true; return; }
        if (size < head.length) head.set(value.subarray(0, head.length - size), size);
        size += value.length;
        if (!job.manual && size > maxBytes) throw Error('大图，请点击手动解码');
        chunks.push(value);
    }
    try {
        while (!ended && size < head.length) await read();
        const header = head.subarray(0, Math.min(size, head.length));
        if (!classify(url, header)) return null;
        const marker = core.pngReadMarker(header, salt);
        if (marker?.saltOk === false) throw Error('盐值不匹配');
        const dimensions = new DataView(header.buffer, header.byteOffset, header.byteLength);
        if (!job.manual && manualOnly({width: dimensions.getUint32(16), height: dimensions.getUint32(20), size: Number(response.headers.get('Content-Length'))}))
            throw Error('大图，请点击手动解码');
        onMarker();
        await takeBody(job);
        try {
            signal.throwIfAborted();
            while (!ended) await read();
            /* 延迟加载 Worker 模块: 它带宿主打包器的 text import，Node 单测不需要加载 */
            const { decodeReceived } = await import('./receive-worker.mjs');
            return await decodeReceived(new Blob(chunks, { type: 'image/png' }), salt, signal, job.manual);
        } finally { releaseBody(); }
    } finally {
        if (!ended) void reader.cancel().catch(() => {});
    }
}

// Discord can replace the thumbnail, the entire row, or the URL's signed query.
// Share the work by immutable attachment path and salt, not by DOM node.
const jobs = new Map();
const idle = new Set();
let idleBytes = 0;
const jobKey = (url, salt) => JSON.stringify([url.pathname, salt]);

function wake(job) {
    clearTimeout(job.expiry);
    if (idle.delete(job)) idleBytes -= job.bytes;
}

function evict(job) {
    wake(job);
    if (jobs.get(job.key) === job) jobs.delete(job.key);
    job.controller.abort();
    if (job.src) URL.revokeObjectURL(job.src);
}

function rest(job) {
    if (job.listeners.size || jobs.get(job.key) !== job) return;
    wake(job);
    if (!job.src) {
        // Allow a brief gap while React remounts the replacement row.
        job.expiry = setTimeout(() => evict(job), 1500);
        return;
    }
    idle.add(job);
    idleBytes += job.bytes;
    job.expiry = setTimeout(() => evict(job), 60 * 60_000);
    while (idle.size > 128 || idleBytes > 256 * 1024 * 1024) evict(idle.values().next().value);
}

async function resolveJob(job, url, salt, automatic) {
    const { signal } = job.controller;
    if (!job.manual) job.timeout = setTimeout(() => job.controller.abort(), 60_000);
    let src;
    try {
        const blob = await decodeAttachment(job, url, salt, signal, () => {
            job.confirmed = true;
            for (const listener of job.listeners) listener();
        }, automatic);
        signal.throwIfAborted();
        if (!blob) return null;
        src = URL.createObjectURL(blob);
        const ready = new Image();
        ready.src = src;
        await ready.decode();
        signal.throwIfAborted();
        job.width = ready.naturalWidth;
        job.height = ready.naturalHeight;
        job.blob = blob;
        job.src = src;
        job.bytes = blob.size;
        rest(job);
        return src;
    } finally {
        clearTimeout(job.timeout);
        if (!job.src) {
            if (src) URL.revokeObjectURL(src);
            evict(job);
        }
    }
}

export function hasDecode(url, salt) {
    return jobs.has(jobKey(url, salt));
}

export function acquireDecode(url, salt, onMarker, automatic) {
    const key = jobKey(url, salt);
    let job = jobs.get(key);
    if (!job) {
        job = { key, listeners: new Set(), controller: new AbortController(), urgent: !automatic, manual: !automatic };
        jobs.set(key, job);
        job.promise = resolveJob(job, url, salt, automatic);
    }
    function requestManual() {
        job.manual = job.urgent = true;
        clearTimeout(job.timeout);
    }
    if (!automatic) requestManual();
    wake(job);
    job.listeners.add(onMarker);
    return {
        ready: job.src,
        confirmed: job.confirmed,
        promise: job.promise,
        promote() { job.urgent = true; },
        requestManual,
        // The viewer can outlive its chat row, including during channel switches.
        pinViewer() {
            const pin = () => {};
            job.listeners.add(pin);
            return {
                item: { url: job.src, blob: job.blob, width: job.width, height: job.height },
                release() { if (job.listeners.delete(pin)) rest(job); }
            };
        },
        release() { if (job.listeners.delete(onMarker)) rest(job); }
    };
}

export function clearDecodes() {
    for (const job of jobs.values()) evict(job);
    import('./receive-worker.mjs').then(m => m.stopWorker()).catch(() => {});
    ordinary.clear();
    marked.clear();
}

export function tileFor(row, url) {
    const matches = new Set();
    const matchesURL = value => sameTarget(value, url);
    for (const img of row.querySelectorAll('img')) {
        if (matchesURL(img.src) || matchesURL(img.currentSrc)) matches.add(img);
    }
    if (!matches.size) for (const link of row.querySelectorAll('a[href]')) {
        if (!matchesURL(link.href)) continue;
        for (let el = link; el && el !== row; el = el.parentElement) {
            if (el.querySelectorAll('a[href]').length > 1) break;
            const imgs = el.querySelectorAll('img');
            if (imgs.length === 1) matches.add(imgs[0]);
            if (imgs.length) break;
        }
    }
    const visible = [...matches].filter(img => !img.closest('[class*="spoiler" i],[class*="obscur" i],[data-spoiler],[aria-hidden="true"]'));
    return visible.length === 1 ? visible[0] : null;
}

// Paint on the existing replaced element: its source, intrinsic size, focus target, rounded
// clipping, and layout remain under Discord's control. Only our CSS properties are restored.
export function paint(img, src, fade = false) {
    const css = { 'background-image': `url("${src}")`, 'background-size': 'contain', 'background-position': 'left center', 'background-repeat': 'no-repeat', 'object-position': '-100000px -100000px' };
    const restore = [];
    for (const [k, v] of Object.entries(css)) {
        const old = img.style.getPropertyValue(k), priority = img.style.getPropertyPriority(k);
        img.style.setProperty(k, v, 'important'); const owned = img.style.getPropertyValue(k);
        restore.push(() => { if (img.style.getPropertyValue(k) === owned && img.style.getPropertyPriority(k) === 'important') { if (old) img.style.setProperty(k, old, priority); else img.style.removeProperty(k); } });
    }
    const animation = fade && !matchMedia('(prefers-reduced-motion: reduce)').matches
        ? img.animate([{ opacity: 0.25 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' })
        : null;
    return () => { animation?.cancel(); restore.forEach(fn => fn()); };
}
