import core from './engine.mjs';
import { decodeFile, previewBlob, previewPixels, maxBytes } from './media.mjs';

// Only consider the original of an attachment the host gave this specific message.
export function attachmentSource(a, channel) {
    if (!a || !/^\d+$/.test(a.id) || !/^\d+$/.test(channel) || a.spoiler || a.flags || /^SPOILER_/i.test(a.filename || '') || !/\.png$/i.test(a.filename || '') || !(a.size > 0 && a.size <= maxBytes)) return null;
    try {
        const u = new URL(a.url);
        if (u.origin !== 'https://cdn.discordapp.com' || u.username || u.password || !u.pathname.startsWith(`/attachments/${channel}/${a.id}/`) || u.pathname.split('/').length !== 5) return null;
        return u;
    } catch { return null; }
}

function readError(status) {
    const error = Error(`无法读取附件（HTTP ${status}）`);
    error.retryable = status === 408 || status === 429 || status >= 500;
    return error;
}
const policy = { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' };
let avifBroken = false;

/** 只取前 128 字节读 moEg 标记 (w/h/saltOk/权威 tile T)。不拉原图。 */
export async function peekMarker(url, salt, signal, get = fetch) {
    const response = await get(url, { ...policy, signal, headers: { Range: 'bytes=0-127' } });
    if (!response.ok || !response.body) throw readError(response.status);
    const reader = response.body.getReader();
    const buf = new Uint8Array(128); let pos = 0;
    try {
        while (pos < 128) {
            const { value, done } = await reader.read();
            if (done) break;
            const n = Math.min(value.length, 128 - pos);
            buf.set(value.subarray(0, n), pos); pos += n;
        }
    } finally { try { await reader.cancel(); } catch (e) {} }
    if (pos < 33 || !core.pngMarkerPayload(buf.subarray(0, pos))) return null;
    return core.pngReadMarker(buf.subarray(0, pos), salt);
}

/** 第二档「云端预览细解」: 向 Discord 媒体代理要【编码图原尺寸】avif (~451KB) → webp (~337KB)。
 *  S=1 时 decodePreview 走置换双射快路径, 视觉无损; 逐像素精确原图只在点下载时才拉。 */
async function cloudPreview(orig, marker, salt, signal) {
    const T = marker.T || core.v3TileSize(marker.w, marker.h);
    const F = core.V3_FRAME || 12;
    const encW = Math.ceil(marker.w / T) * T + 2 * F;
    const encH = Math.ceil(marker.h / T) * T + 2 * F;
    for (const ext of ['avif', 'webp']) {
        if (ext === 'avif' && avifBroken) continue;
        let u;
        try {
            u = new URL(orig);
            if (!/^cdn\.discordapp\.com$/i.test(u.hostname)) return null;
            u.hostname = 'media.discordapp.net';
            u.searchParams.set('width', String(encW));
            u.searchParams.set('height', String(encH));
            u.searchParams.set('format', ext);
            for (const q of ['quality', 'animated', 'size']) u.searchParams.delete(q);
        } catch { return null; }
        let res;
        try { res = await fetch(u.href, { ...policy, signal }); }
        catch (e) { if (e?.name === 'AbortError') throw e; continue; }
        if (!res.ok) continue;
        const blob = await res.blob();
        if (!blob.size || blob.size > maxBytes) continue;
        try {
            const pv = await previewBlob(blob, { w: marker.w, h: marker.h, salt, tile: marker.T || undefined });
            if (pv) return pv;
        } catch (e) { if (e?.name === 'AbortError') throw e; }
        if (ext === 'avif') avifBroken = true;
    }
    return null;
}

/** 第一档「本地粗解」: 屏幕上已有的本地缩略图/缓存字节, 零下载。
 *  blob:/data: 同源图 → canvas 直读像素 (避开 fetch(blob:) 受页面 CSP connect-src 限制);
 *  http 缩略图 → fetch cache:'force-cache' 复用已下过的那份。 */
async function localPreview(img, marker, salt, signal) {
    const s = img.currentSrc || img.src;
    const opts = { w: marker.w, h: marker.h, salt, tile: marker.T || undefined };
    if (!s || !/^(https?:|blob:|data:)/i.test(s)) return null;
    try {
        const w = img.naturalWidth || 0, h = img.naturalHeight || 0;
        if (w > 0 && h > 0 && /^(blob:|data:)/i.test(s)) {
            const c = document.createElement('canvas'); c.width = w; c.height = h;
            const g = c.getContext('2d', { willReadFrequently: true });
            g.drawImage(img, 0, 0, w, h);
            return await previewPixels(g.getImageData(0, 0, w, h), opts);
        }
    } catch (e) { if (e?.name === 'AbortError') throw e; }
    try {
        const res = await fetch(s, { ...policy, cache: 'force-cache', signal });
        if (!res.ok) return null;
        const blob = await res.blob();
        if (!blob.size || blob.size > maxBytes) return null;
        return await previewBlob(blob, opts);
    } catch (e) { if (e?.name === 'AbortError') throw e; return null; }
}

/** 点「下载」才拉逐像素精确原图 (整份 PNG → 无损还原)。 */
export async function downloadExact(message, a, salt) {
    const url = attachmentSource(a, String(message.channel_id));
    if (!url) throw Error('这不是 MoeGuard 附件');
    const res = await fetch(url.href, { ...policy });
    if (!res.ok) throw readError(res.status);
    const blob = await res.blob();
    if (!blob.size || blob.size > maxBytes) throw Error('附件大小超出上限');
    return decodeFile(blob, salt);
}

const queue = new Set(); let running = 0;
function pump() {
    while (running < 2 && queue.size) {
        const middle = window.innerHeight / 2;
        const distance = j => Math.abs(j.img.getBoundingClientRect().top - middle);
        const next = [...queue].sort((a, b) => distance(a) - distance(b))[0];
        queue.delete(next); ++running;
        next.run().catch(e => { if (e?.name !== 'AbortError') console.warn('MoeGuard：附件还原失败，保留原图'); }).finally(() => { --running; pump(); });
    }
}
function scrollRoot(el) {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) if (/auto|scroll/.test(getComputedStyle(p).overflowY) && p.clientHeight) return p;
    return null;
}
function tileFor(row, u) {
    const matches = [];
    for (const link of row.querySelectorAll('a[href]')) {
        let path; try { const x = new URL(link.href); if (!['https://cdn.discordapp.com','https://media.discordapp.net'].includes(x.origin)) continue; path = x.pathname; } catch { continue; }
        if (path !== u.pathname) continue;
        for (let el = link; el && el !== row; el = el.parentElement) {
            if (el.querySelectorAll('a[href]').length > 1) break;
            const imgs = el.querySelectorAll('img');
            if (imgs.length) { if (imgs.length === 1 && !imgs[0].closest('[class*="spoiler" i],[class*="obscur" i],[data-spoiler],[aria-hidden="true"]')) matches.push(imgs[0]); break; }
        }
    }
    return matches.length === 1 ? matches[0] : null;
}

// Paint on the existing replaced element: its source, intrinsic size, focus target, rounded
// clipping, and layout remain under Discord's control. Only our CSS properties are restored.
function paint(img, src) {
    const css = { 'background-image': `url("${src}")`, 'background-size': 'contain', 'background-position': 'center', 'background-repeat': 'no-repeat', 'object-position': '-100000px -100000px' };
    const restore = [];
    for (const [k, v] of Object.entries(css)) {
        const old = img.style.getPropertyValue(k), priority = img.style.getPropertyPriority(k);
        img.style.setProperty(k, v, 'important'); const owned = img.style.getPropertyValue(k);
        restore.push(() => { if (img.style.getPropertyValue(k) === owned && img.style.getPropertyPriority(k) === 'important') { if (old) img.style.setProperty(k, old, priority); else img.style.removeProperty(k); } });
    }
    return () => restore.forEach(fn => fn());
}

// Called by an Equicord message accessory; no global chat observer and no requests for
// other channels, hidden/spoiler attachments or ordinary thumbnails outside the window.
export function bindAttachment(mark, message, a, salt, onPaint) {
    const url = attachmentSource(a, String(message.channel_id)); if (!url) return () => {};
    const row = mark.closest('[id^="chat-messages-"],[data-list-item-id^="chat-messages___"]');
    const sameRow = () => row && [row.id, row.getAttribute('data-list-item-id') || ''].some(x => x.endsWith('-' + message.id) || x === 'chat-messages___' + message.id);
    if (!sameRow()) return () => {};
    const root = scrollRoot(row); let state, io, stopped = false;
    function clear() {
        if (!state) return;
        const s = state; state = null; queue.delete(s); s.abort.abort(); io?.unobserve(s.img);
        if (s.undo) { s.undo(); onPaint(null); } if (s.object) URL.revokeObjectURL(s.object);
    }
    function sync() {
        const img = sameRow() && tileFor(row, url);
        if (stopped) return;
        if (img && state?.img === img && state.native === img.src) return;
        clear(); if (!img) return;
        const s = { img, native: img.src, abort: new AbortController(), started: false, inside: false, entry: 0, tries: 0, object: null, undo: null };
        const live = () => state === s && img.isConnected && mark.isConnected && sameRow() && tileFor(row, url) === img && img.src === s.native;
        s.run = async () => {
            if (!live() || s.started || !s.inside) return;
            s.started = true; ++s.tries; const entry = s.entry;
            function present(object, kind) {
                if (s.object) { try { URL.revokeObjectURL(s.object); } catch (e) {} }
                if (s.undo) { s.undo(); s.undo = null; }
                s.object = object; s.undo = paint(img, object); onPaint(object, kind);
            }
            try {
                // ⓪ 预筛: 只看 128 字节标记, 不拉原图
                const marker = await peekMarker(url.href, salt, s.abort.signal);
                if (!live() || !marker || !marker.saltOk || !(marker.w > 0) || !(marker.h > 0)) return;
                // ① 本地粗解 (屏幕上已有字节, 零下载) 立刻上屏 → 角标「解码中」
                let localPv = null;
                try { localPv = await localPreview(s.img, marker, salt, s.abort.signal); }
                catch (e) { if (e?.name === 'AbortError') throw e; }
                if (localPv && live() && !s.abort.signal.aborted) {
                    present(URL.createObjectURL(localPv.blob), localPv.scale <= 1.15 ? 'fine' : 'preview');
                }
                if (localPv && localPv.scale <= 1.15) return;
                // ② 云端预览细解 (原尺寸 avif → webp, 视觉无损) → 角标「已解码」; 失败保留本地糙解
                const cloudPv = await cloudPreview(url.href, marker, salt, s.abort.signal);
                if (!live() || s.abort.signal.aborted) return;
                if (cloudPv) present(URL.createObjectURL(cloudPv.blob), 'fine');
                else if (!localPv) onPaint(null, 'failed');
            } catch (e) {
                if (live() && !s.abort.signal.aborted && s.tries < 3 && (e?.retryable || e instanceof TypeError)) {
                    s.started = false;
                    if (s.inside) { queue.add(s); }   // 还可见就排队再试 (退避交给 pump 轮次)
                    else if (s.entry !== entry) queue.add(s);
                } else if (live() && !s.object) onPaint(null, 'failed');
                throw e;
            }
        };
        state = s; io.observe(img);
    }
    function measure() {
        io?.disconnect(); io = new IntersectionObserver(entries => {
            for (const it of entries) if (state?.img === it.target && state.inside !== it.isIntersecting) {
                state.inside = it.isIntersecting;
                if (state.inside) { ++state.entry; if (!state.started) queue.add(state); }
                else queue.delete(state);
            }
            pump();
        }, { root, rootMargin: `${2 * (root?.clientHeight || innerHeight)}px 0px` });
        if (state) io.observe(state.img);
    }
    measure(); const resize = new ResizeObserver(measure); resize.observe(root || document.documentElement);
    const mutations = new MutationObserver(sync); mutations.observe(row, { childList: true, subtree: true, attributes: true, attributeFilter: ['src','href','id','class','aria-hidden','data-spoiler','data-list-item-id'] }); sync();
    return () => { stopped = true; mutations.disconnect(); resize.disconnect(); io.disconnect(); clear(); };
}
